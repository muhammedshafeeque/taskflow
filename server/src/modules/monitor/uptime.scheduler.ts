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

async function runCheck(check: {
  _id: unknown;
  taskflowOrganizationId: unknown;
  projectId: unknown;
  environmentId?: unknown;
  appId?: unknown;
  url: string;
  method?: string;
  expectedStatus?: number;
  intervalMinutes?: number;
}) {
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
  const latencyMs = Date.now() - started;
  // During a maintenance window the sample is kept but left out of uptime, SLOs and outages, and nothing alerts (AUT-433).
  const scope = {
    environmentId: check.environmentId ? String(check.environmentId) : undefined,
    appId: check.appId ? String(check.appId) : undefined,
    checkId: String(check._id),
  };
  const maintenance = Boolean(await activeMaintenance(String(check.projectId), scope).catch(() => null));
  await MonitorUptimeSample.create({
    taskflowOrganizationId: check.taskflowOrganizationId,
    projectId: check.projectId,
    checkId: check._id,
    ok,
    status,
    latencyMs,
    error,
    ...(maintenance ? { maintenance: true } : {}),
    timestamp: new Date(),
  });
  const interval = Math.max(1, check.intervalMinutes ?? 5);
  await MonitorUptimeCheck.updateOne(
    { _id: check._id },
    { $set: { nextRunAt: new Date(Date.now() + interval * 60 * 1000) } }
  );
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
      body: error || `HTTP ${status ?? '?'}`,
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

export function startMonitorUptimeScheduler(): void {
  setInterval(() => {
    void (async () => {
      // Checks a maintenance window covered run again as soon as it ends (AUT-433).
      await handleEndedWindows().catch((err) => console.error('monitor maintenance:', err));
      const due = await MonitorUptimeCheck.find({
        enabled: true,
        nextRunAt: { $lte: new Date() },
      })
        .limit(20)
        .lean();
      for (const check of due) {
        await runCheck(check);
        // Certificate and domain expiry, when due (AUT-422). A failure here never stops the uptime check.
        await refreshExpiry(check as unknown as Parameters<typeof refreshExpiry>[0]).catch((err) => console.error('monitor expiry:', err));
      }
      // Late heartbeats and missed runs (AUT-423).
      await checkLateHeartbeats().catch((err) => console.error('monitor heartbeats:', err));
      // Servers that stopped sending metrics (AUT-424).
      await checkSilentServers().catch((err) => console.error('monitor servers:', err));
      // Hourly totals and anomalies against each app's normal (AUT-427).
      await runAnomalyCheck().catch((err) => console.error('monitor anomalies:', err));
      // Daily uptime and SLO totals kept long term (AUT-431).
      await rollupDaily().catch((err) => console.error('monitor rollup:', err));
    })().catch((err) => console.error('monitor uptime:', err));
  }, 30_000);
}
