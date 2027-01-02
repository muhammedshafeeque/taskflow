import { MonitorUptimeCheck, MonitorUptimeSample } from './monitor.models';
import { evaluateMonitorAlerts } from './alert.service';
import { pageOnCall } from './onCall.service';
import { assertSafeOutboundUrl } from '../../utils/safeUrl';
import { refreshExpiry } from './expiry.service';
import { checkLateHeartbeats } from './heartbeat.service';
import { checkSilentServers } from './metrics.service';
import { closeIncidents } from './incidents.service';
import { runAnomalyCheck } from './anomaly.service';
import { recordUptimeResult, rollupDaily } from './slo.service';
import { activeMaintenance, handleEndedWindows } from './maintenance.service';

type UptimeCheckInput = {
  _id: unknown;
  taskflowOrganizationId: unknown;
  projectId: unknown;
  environmentId?: unknown;
  appId?: unknown;
  url: string;
  method?: string;
  expectedStatus?: number;
  intervalMinutes?: number;
  confirmAttempts?: number | null;
};

/** Seconds between a failed attempt and the next one (AUT-441). */
export const UPTIME_RETRY_DELAY_MS = Math.max(0, Math.min(60, Number(process.env.MONITOR_UPTIME_RETRY_SECONDS ?? 5))) * 1000;

/** Failed attempts in a row before a check counts as down: the check's own number, 1 to 5, default 2 (AUT-441). */
export function attemptsToConfirm(check: { confirmAttempts?: number | null }): number {
  const n = Math.round(Number(check.confirmAttempts));
  return Number.isFinite(n) && n >= 1 ? Math.min(5, n) : 2;
}

/** One request to the check's address. */
async function probe(check: UptimeCheckInput): Promise<{ ok: boolean; status?: number; error?: string; latencyMs: number }> {
  const started = Date.now();
  let ok = false;
  let status: number | undefined;
  let error: string | undefined;
  try {
    const safeUrl = assertSafeOutboundUrl(check.url, 'Uptime URL');
    const res = await fetch(safeUrl, {
      method: check.method === 'HEAD' ? 'HEAD' : 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    status = res.status;
    ok = status === (check.expectedStatus ?? 200);
  } catch (err) {
    error = err instanceof Error ? err.message : 'request failed';
  }
  return { ok, status, error, latencyMs: Date.now() - started };
}

/**
 * Runs one check. A failure is tried again a few seconds later, and the check only counts as down, pages on-call
 * and alerts when every attempt in a row fails; a brief network problem on our side no longer pages (AUT-441).
 * The sample, uptime and SLO figures follow that confirmed result.
 */
export async function runCheck(check: UptimeCheckInput, opts: { retryDelayMs?: number } = {}) {
  // During a maintenance window the sample is kept but left out of uptime, SLOs and outages, and nothing alerts (AUT-433).
  const scope = {
    environmentId: check.environmentId ? String(check.environmentId) : undefined,
    appId: check.appId ? String(check.appId) : undefined,
    checkId: String(check._id),
  };
  const maintenance = Boolean(await activeMaintenance(String(check.projectId), scope).catch(() => null));
  const wanted = maintenance ? 1 : attemptsToConfirm(check);
  const delay = opts.retryDelayMs ?? UPTIME_RETRY_DELAY_MS;
  let result = await probe(check);
  let attempts = 1;
  while (!result.ok && attempts < wanted) {
    if (delay) await new Promise((r) => setTimeout(r, delay));
    result = await probe(check);
    attempts += 1;
  }
  const { ok, status, error, latencyMs } = result;
  await MonitorUptimeSample.create({
    taskflowOrganizationId: check.taskflowOrganizationId,
    projectId: check.projectId,
    checkId: check._id,
    ok,
    status,
    latencyMs,
    error,
    attempts,
    ...(maintenance ? { maintenance: true } : {}),
    timestamp: new Date(),
  });
  // The next run time was moved when the check was claimed (AUT-440), before the request started.
  if (maintenance && !ok) return;
  // Outages are kept past sample expiry for client reports (AUT-431).
  await recordUptimeResult(check, ok, error || (ok ? undefined : `HTTP ${status ?? '?'}`)).catch((err) => console.error('monitor outage:', err));
  if (ok) {
    // The outage is over: the next failure is a new incident (AUT-426).
    await closeIncidents(String(check.projectId), `uptime:${String(check._id)}`).catch(() => undefined);
  }
  if (!ok) {
    void pageOnCall({
      projectId: String(check.projectId),
      title: `Down: ${check.url}`,
      body: `${error || `HTTP ${status ?? '?'}`}${attempts > 1 ? ` (failed ${attempts} times in a row)` : ''}`,
      link: `/monitor/${check.projectId}/uptime`,
      dedupeKey: `uptime:${check._id}`,
      scope,
    });
    evaluateMonitorAlerts({
      kind: 'uptime',
      orgId: String(check.taskflowOrganizationId),
      projectId: String(check.projectId),
      // So the failure lands on the configuration items mapped to this app or environment (AUT-208).
      environmentId: check.environmentId ? String(check.environmentId) : undefined,
      appId: check.appId ? String(check.appId) : undefined,
      fields: {
        checkId: String(check._id),
        url: check.url,
        status: String(status ?? ''),
        ok: 'false',
        message: error || `uptime failed ${status ?? ''}`.trim(),
      },
    });
  }
}

type DueCheck = UptimeCheckInput;

/** How many uptime checks run at the same time (AUT-440). */
export const UPTIME_CONCURRENCY = Math.max(1, Math.min(50, Number(process.env.MONITOR_UPTIME_CONCURRENCY) || 8));
/** How many due checks one run claims at most. */
const UPTIME_BATCH = 100;

/**
 * Claims one due check in one step: its next run time moves forward only if it is still due, so a run that
 * overlaps another, or another server, can't pick up the same check (AUT-440).
 */
export async function claimCheck(check: { _id: unknown; intervalMinutes?: number | null }, now = new Date()): Promise<boolean> {
  const interval = Math.max(1, Number(check.intervalMinutes) || 5);
  const claimed = await MonitorUptimeCheck.findOneAndUpdate(
    { _id: check._id, enabled: true, nextRunAt: { $lte: now } },
    { $set: { nextRunAt: new Date(now.getTime() + interval * 60 * 1000) } },
    { new: false, projection: { _id: 1 } }
  ).lean();
  return Boolean(claimed);
}

/** Runs `worker` over `items`, at most `limit` at a time. */
async function inPool<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next];
      next += 1;
      await worker(item).catch((err) => console.error('monitor uptime check:', err));
    }
  });
  await Promise.all(lanes);
}

/**
 * Every due uptime check, each claimed before its request starts and run alongside others up to the limit
 * (AUT-440). Safe to call while an earlier call is still running: each due check gives one sample.
 */
export async function runDueUptimeChecks(opts: { now?: Date; concurrency?: number } = {}): Promise<number> {
  const now = opts.now ?? new Date();
  const due = (await MonitorUptimeCheck.find({ enabled: true, nextRunAt: { $lte: now } })
    .sort({ nextRunAt: 1 })
    .limit(UPTIME_BATCH)
    .lean()) as unknown as DueCheck[];
  let ran = 0;
  await inPool(due, opts.concurrency ?? UPTIME_CONCURRENCY, async (check) => {
    if (!(await claimCheck(check, now))) return;
    ran += 1;
    await runCheck(check);
    // Certificate and domain expiry, when due (AUT-422). A failure here never stops the uptime check.
    await refreshExpiry(check as unknown as Parameters<typeof refreshExpiry>[0]).catch((err) => console.error('monitor expiry:', err));
  });
  return ran;
}

/** Heartbeats, servers, anomalies and daily totals: on their own, so slow sites never hold them up (AUT-440). */
async function runOtherChecks(): Promise<void> {
  // Late heartbeats and missed runs (AUT-423).
  await checkLateHeartbeats().catch((err) => console.error('monitor heartbeats:', err));
  // Servers that stopped sending metrics (AUT-424).
  await checkSilentServers().catch((err) => console.error('monitor servers:', err));
  // Hourly totals and anomalies against each app's normal (AUT-427).
  await runAnomalyCheck().catch((err) => console.error('monitor anomalies:', err));
  // Daily uptime and SLO totals kept long term (AUT-431).
  await rollupDaily().catch((err) => console.error('monitor rollup:', err));
}

export function startMonitorUptimeScheduler(): void {
  // A run that is still going when the next tick comes is left to finish; the tick doesn't start another (AUT-440).
  let uptimeRunning = false;
  let othersRunning = false;
  setInterval(() => {
    if (!uptimeRunning) {
      uptimeRunning = true;
      void (async () => {
        // Checks a maintenance window covered run again as soon as it ends (AUT-433).
        await handleEndedWindows().catch((err) => console.error('monitor maintenance:', err));
        await runDueUptimeChecks();
      })()
        .catch((err) => console.error('monitor uptime:', err))
        .finally(() => {
          uptimeRunning = false;
        });
    }
    if (!othersRunning) {
      othersRunning = true;
      void runOtherChecks()
        .catch((err) => console.error('monitor checks:', err))
        .finally(() => {
          othersRunning = false;
        });
    }
  }, 30_000);
}
