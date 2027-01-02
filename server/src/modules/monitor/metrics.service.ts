import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { MonitorAlertRule, MonitorMetric, MonitorServer } from './monitor.models';
import { assertProjectInWorkspace } from './setup.service';
import { evaluateMonitorAlerts } from './alert.service';

/**
 * Server metrics (AUT-424). An agent (deploy/monitor-agent/monitor-agent.js, or anything that posts the same body)
 * sends CPU, memory, disk and load every minute to `/api/monitor/ingest/metrics` with the app's key. Each host shows
 * up as a server with charts for the last day and week. Alerts: `server_metric` when disk, CPU or memory stays above
 * a limit, and `server_silent` when a server stops reporting.
 */

const MIN = 60_000;
export const DEFAULT_SILENT_MINUTES = 5;

const num = (v: unknown): number | undefined => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? undefined : Number(v));
const pct = (used?: number, total?: number) => (used !== undefined && total ? Math.round((used / total) * 1000) / 10 : undefined);

export type MetricSample = {
  host: string;
  cpuPercent?: number;
  memUsedBytes?: number;
  memTotalBytes?: number;
  memPercent?: number;
  disks: Array<{ mount: string; usedBytes?: number; totalBytes?: number; percent?: number }>;
  diskPercent?: number;
  load1?: number;
  load5?: number;
  load15?: number;
  cpus?: number;
  os?: string;
  timestamp: Date;
};

/** Reads an agent's body into one sample; percentages are worked out from bytes when only bytes are sent. */
export function parseMetricBody(body: Record<string, unknown>): MetricSample {
  const host = String(body.host ?? body.hostname ?? '').trim().slice(0, 200);
  if (!host) throw new ApiError(400, 'host is required');
  const memUsedBytes = num(body.memUsedBytes);
  const memTotalBytes = num(body.memTotalBytes);
  const disksRaw = Array.isArray(body.disks)
    ? (body.disks as Array<Record<string, unknown>>)
    : body.diskUsedBytes !== undefined || body.diskPercent !== undefined
      ? [{ mount: '/', usedBytes: body.diskUsedBytes, totalBytes: body.diskTotalBytes, percent: body.diskPercent }]
      : [];
  const disks = disksRaw.slice(0, 20).map((d) => {
    const usedBytes = num(d.usedBytes);
    const totalBytes = num(d.totalBytes);
    return { mount: String(d.mount ?? '/').slice(0, 200), usedBytes, totalBytes, percent: num(d.percent) ?? pct(usedBytes, totalBytes) };
  });
  const diskPercents = disks.map((d) => d.percent).filter((p): p is number => p !== undefined);
  const clamp = (v?: number) => (v === undefined ? undefined : Math.max(0, Math.min(100, v)));
  const ts = body.timestamp ? new Date(String(body.timestamp)) : new Date();
  return {
    host,
    cpuPercent: clamp(num(body.cpuPercent)),
    memUsedBytes,
    memTotalBytes,
    memPercent: clamp(num(body.memPercent) ?? pct(memUsedBytes, memTotalBytes)),
    disks,
    diskPercent: diskPercents.length ? clamp(Math.max(...diskPercents)) : undefined,
    load1: num(body.load1),
    load5: num(body.load5),
    load15: num(body.load15),
    cpus: num(body.cpus),
    os: body.os ? String(body.os).slice(0, 120) : undefined,
    timestamp: Number.isNaN(ts.getTime()) ? new Date() : ts,
  };
}

export type MetricName = 'disk' | 'cpu' | 'memory';
const FIELD: Record<MetricName, 'diskPercent' | 'cpuPercent' | 'memPercent'> = { disk: 'diskPercent', cpu: 'cpuPercent', memory: 'memPercent' };
const DEFAULT_LIMIT: Record<MetricName, number> = { disk: 90, cpu: 90, memory: 90 };

/** Whether every sample in the window is at or above the limit. Disk fires on one sample; CPU and memory need the whole window. */
export function sustainedAbove(values: Array<number | undefined>, limit: number, needed: number): boolean {
  const v = values.filter((x): x is number => x !== undefined);
  return v.length >= Math.max(1, needed) && v.every((x) => x >= limit);
}

type App = { _id: unknown; taskflowOrganizationId: unknown; projectId: unknown; environmentId: unknown };

export async function ingestMetrics(app: App, body: Record<string, unknown>) {
  const s = parseMetricBody(body);
  const base = { taskflowOrganizationId: app.taskflowOrganizationId, projectId: app.projectId, environmentId: app.environmentId, appId: app._id };
  const server = await MonitorServer.findOneAndUpdate(
    { appId: app._id, host: s.host },
    {
      $setOnInsert: { ...base, host: s.host, firstSeenAt: s.timestamp },
      $set: {
        lastSeenAt: new Date(),
        silentSince: null,
        lastMetrics: { cpuPercent: s.cpuPercent, memPercent: s.memPercent, diskPercent: s.diskPercent, disks: s.disks, load1: s.load1, load5: s.load5, load15: s.load15, memTotalBytes: s.memTotalBytes, timestamp: s.timestamp },
        ...(s.os ? { os: s.os } : {}),
        ...(s.cpus ? { cpus: s.cpus } : {}),
      },
    },
    { upsert: true, new: false }
  ).lean();
  const created = await MonitorServer.findOne({ appId: app._id, host: s.host }).select('_id').lean();
  await MonitorMetric.create({ ...base, serverId: created!._id, host: s.host, cpuPercent: s.cpuPercent, memPercent: s.memPercent, diskPercent: s.diskPercent, load1: s.load1, timestamp: s.timestamp });

  const orgId = String(app.taskflowOrganizationId);
  const projectId = String(app.projectId);
  const ctxBase = { orgId, projectId, environmentId: String(app.environmentId), appId: String(app._id) };
  // A server that was silent is back.
  if (server?.silentSince) {
    evaluateMonitorAlerts({ kind: 'servers', ...ctxBase, fields: { host: s.host, serverId: String(created!._id), state: 'recovered', message: `${s.host} is reporting again` } });
  }
  await checkMetricRules(projectId, String(created!._id), s, ctxBase);
  return { ok: true, serverId: String(created!._id) };
}

async function checkMetricRules(projectId: string, serverId: string, s: MetricSample, ctxBase: { orgId: string; projectId: string; environmentId: string; appId: string }) {
  const rules = await MonitorAlertRule.find({ projectId, enabled: true, trigger: 'server_metric' }).select('conditions').lean();
  const checked = new Set<string>();
  for (const rule of rules) {
    const c = (rule.conditions ?? {}) as { metric?: string; thresholdPercent?: number; forMinutes?: number };
    const metric = (['disk', 'cpu', 'memory'].includes(String(c.metric)) ? c.metric : 'disk') as MetricName;
    const limit = num(c.thresholdPercent) ?? DEFAULT_LIMIT[metric];
    const forMinutes = metric === 'disk' ? 0 : Math.max(1, num(c.forMinutes) ?? 5);
    const key = `${metric}:${limit}:${forMinutes}`;
    if (checked.has(key)) continue;
    checked.add(key);
    const now = s[FIELD[metric]];
    if (now === undefined || now < limit) continue;
    let ok = true;
    if (forMinutes > 0) {
      const since = new Date(s.timestamp.getTime() - forMinutes * MIN);
      const rows = await MonitorMetric.find({ serverId, timestamp: { $gte: since } }).select(FIELD[metric]).lean();
      // About one sample a minute; ask for most of the window so a missed sample does not hide a real problem.
      ok = sustainedAbove(rows.map((r) => (r as unknown as Record<string, number | undefined>)[FIELD[metric]]), limit, Math.max(2, Math.floor(forMinutes * 0.8)));
    }
    if (!ok) continue;
    const label = metric === 'disk' ? 'Disk' : metric === 'cpu' ? 'CPU' : 'Memory';
    evaluateMonitorAlerts({
      kind: 'servers',
      ...ctxBase,
      fields: {
        host: s.host,
        serverId,
        state: 'high',
        metric,
        value: String(now),
        thresholdPercent: String(limit),
        forMinutes: String(forMinutes),
        message: `${label} on ${s.host} is ${now}%${forMinutes ? ` for ${forMinutes} min` : ''} (limit ${limit}%)`,
      },
    });
  }
}

/** Servers that stopped reporting: raise server_silent once, until they report again. Called by the scheduler. */
export async function checkSilentServers(now = new Date()) {
  const rules = await MonitorAlertRule.find({ enabled: true, trigger: 'server_silent' }).select('projectId conditions').lean();
  const byProject = new Map<string, number>();
  for (const r of rules) {
    const m = Math.max(1, num((r.conditions as { silentMinutes?: number } | undefined)?.silentMinutes) ?? DEFAULT_SILENT_MINUTES);
    const k = String(r.projectId);
    byProject.set(k, Math.min(byProject.get(k) ?? m, m));
  }
  for (const [projectId, minutes] of byProject) {
    const quiet = await MonitorServer.find({ projectId, silentSince: null, lastSeenAt: { $lt: new Date(now.getTime() - minutes * MIN) } }).limit(50).lean();
    for (const srv of quiet) {
      const res = await MonitorServer.updateOne({ _id: srv._id, silentSince: null }, { $set: { silentSince: now } });
      if (!res.modifiedCount) continue;
      evaluateMonitorAlerts({
        kind: 'servers',
        orgId: String(srv.taskflowOrganizationId),
        projectId,
        environmentId: String(srv.environmentId),
        appId: String(srv.appId),
        fields: { host: srv.host, serverId: String(srv._id), state: 'silent', message: `${srv.host} has not reported for ${minutes} min (last at ${new Date(srv.lastSeenAt!).toUTCString()})` },
      });
    }
  }
}

export async function listServers(workspaceId: string | null | undefined, projectId: string) {
  const orgId = requireWorkspaceId(workspaceId);
  await assertProjectInWorkspace(projectId, orgId);
  return MonitorServer.find({ taskflowOrganizationId: toOrgOid(orgId), projectId }).sort({ host: 1 }).lean();
}

/** Averages (and peaks) per time bucket: 15 minutes over a day, 2 hours over a week. */
export async function serverSeries(workspaceId: string | null | undefined, projectId: string, serverId: string, range: string) {
  const orgId = requireWorkspaceId(workspaceId);
  await assertProjectInWorkspace(projectId, orgId);
  if (!mongoose.Types.ObjectId.isValid(serverId)) throw new ApiError(404, 'Server not found');
  const server = await MonitorServer.findOne({ _id: serverId, taskflowOrganizationId: toOrgOid(orgId), projectId }).lean();
  if (!server) throw new ApiError(404, 'Server not found');
  const week = range === '7d';
  const bucketMs = (week ? 120 : 15) * MIN;
  const since = new Date(Date.now() - (week ? 7 : 1) * 24 * 60 * MIN);
  const rows = await MonitorMetric.aggregate<{ _id: number; cpu: number | null; mem: number | null; disk: number | null; cpuMax: number | null; load1: number | null }>([
    { $match: { serverId: new mongoose.Types.ObjectId(serverId), timestamp: { $gte: since } } },
    {
      $group: {
        _id: { $subtract: [{ $toLong: '$timestamp' }, { $mod: [{ $toLong: '$timestamp' }, bucketMs] }] },
        cpu: { $avg: '$cpuPercent' },
        cpuMax: { $max: '$cpuPercent' },
        mem: { $avg: '$memPercent' },
        disk: { $max: '$diskPercent' },
        load1: { $avg: '$load1' },
      },
    },
    { $sort: { _id: 1 } },
  ]);
  const round = (v: number | null) => (v === null || v === undefined ? null : Math.round(v * 10) / 10);
  return {
    server,
    range: week ? '7d' : '24h',
    bucketMinutes: bucketMs / MIN,
    points: rows.map((r) => ({ at: new Date(Number(r._id)).toISOString(), cpu: round(r.cpu), cpuMax: round(r.cpuMax), memory: round(r.mem), disk: round(r.disk), load1: round(r.load1) })),
  };
}

export async function deleteServer(workspaceId: string | null | undefined, projectId: string, serverId: string) {
  const orgId = requireWorkspaceId(workspaceId);
  await assertProjectInWorkspace(projectId, orgId);
  const res = await MonitorServer.deleteOne({ _id: serverId, taskflowOrganizationId: toOrgOid(orgId), projectId });
  if (!res.deletedCount) throw new ApiError(404, 'Server not found');
  await MonitorMetric.deleteMany({ serverId });
  return { ok: true };
}
