import crypto from 'crypto';
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { isValidTimeZone, nextOccurrence, parseCron } from '../issues/recurring/recurrenceSchedule';
import { MonitorHeartbeat, MonitorHeartbeatPing } from './monitor.models';
import { assertProjectInWorkspace } from './setup.service';
import { evaluateMonitorAlerts } from './alert.service';
import { pageOnCall } from './onCall.service';

/**
 * Heartbeat checks for cron jobs and background workers (AUT-423). A job calls its ping URL when it starts and when
 * it finishes (or fails). Monitor knows when the next ping is due from an interval or a cron schedule, and raises
 * `heartbeat_missed` when one is later than the grace period, when a fail ping arrives, and when pings resume.
 */

const MIN = 60_000;
export type HeartbeatSchedule = { type: 'interval' | 'cron'; intervalMinutes?: number; cron?: string; timezone?: string };
export type PingKind = 'start' | 'success' | 'fail';

/** When the next success ping is due, counting from the last one (or from when the check was made). */
export function nextDue(schedule: HeartbeatSchedule, from: Date): Date | null {
  if (schedule.type === 'cron') {
    const at = nextOccurrence({ frequency: 'cron', cron: schedule.cron ?? '', timeZone: schedule.timezone || 'UTC' }, 0, from.getTime());
    return at === null ? null : new Date(at);
  }
  return new Date(from.getTime() + Math.max(1, schedule.intervalMinutes ?? 60) * MIN);
}

/** A problem with a schedule, in words, or null when it is fine. */
export function scheduleProblem(s: HeartbeatSchedule): string | null {
  if (s.type === 'cron') {
    if (!parseCron(s.cron ?? '')) return 'Use a 5-part cron schedule: minute hour day-of-month month day-of-week';
    if (s.timezone && !isValidTimeZone(s.timezone)) return 'Unknown time zone';
    return null;
  }
  const n = Number(s.intervalMinutes);
  if (!Number.isInteger(n) || n < 1 || n > 60 * 24 * 31) return 'The interval is 1 minute to 31 days';
  return null;
}

/**
 * How many expected runs were missed by `now`, and when the next one is due after them. A run counts as missed once
 * its due time plus the grace period has passed.
 */
export function countMissed(schedule: HeartbeatSchedule, dueAt: Date, graceMinutes: number, now: Date, limit = 1000) {
  let missed = 0;
  let due: Date | null = dueAt;
  while (due && due.getTime() + graceMinutes * MIN < now.getTime() && missed < limit) {
    missed += 1;
    due = nextDue(schedule, due);
  }
  return { missed, nextDueAt: due };
}

export function newPingToken(): string {
  return crypto.randomBytes(18).toString('base64url');
}

export function pingPath(token: string) {
  return `/api/monitor/heartbeat/${token}`;
}

type HeartbeatDoc = {
  _id: unknown;
  taskflowOrganizationId: unknown;
  projectId: unknown;
  environmentId?: unknown;
  appId?: unknown;
  name: string;
  schedule: HeartbeatSchedule;
  graceMinutes: number;
  status: string;
  lastStartAt?: Date;
  nextDueAt?: Date;
};

function raise(hb: HeartbeatDoc, state: 'late' | 'failed' | 'recovered', message: string) {
  const projectId = String(hb.projectId);
  if (state !== 'recovered') {
    void pageOnCall({
      projectId,
      title: state === 'late' ? `Heartbeat late: ${hb.name}` : `Job failed: ${hb.name}`,
      body: message,
      link: `/monitor/${projectId}/uptime`,
      dedupeKey: `heartbeat:${String(hb._id)}`,
      scope: { environmentId: hb.environmentId ? String(hb.environmentId) : undefined, appId: hb.appId ? String(hb.appId) : undefined },
    });
  }
  evaluateMonitorAlerts({
    kind: 'heartbeat',
    orgId: String(hb.taskflowOrganizationId),
    projectId,
    environmentId: hb.environmentId ? String(hb.environmentId) : undefined,
    appId: hb.appId ? String(hb.appId) : undefined,
    fields: { heartbeatId: String(hb._id), name: hb.name, state, message },
  });
}

/** Records a ping from a job. Unknown tokens are refused without saying more. */
export async function recordPing(token: string, kind: PingKind, input: { durationMs?: unknown; message?: unknown }, now = new Date()) {
  const t = String(token ?? '').trim();
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(t)) throw new ApiError(404, 'Unknown heartbeat');
  const hb = (await MonitorHeartbeat.findOne({ token: t }).lean()) as unknown as (HeartbeatDoc & { enabled?: boolean }) | null;
  if (!hb) throw new ApiError(404, 'Unknown heartbeat');
  if (hb.enabled === false) return { ok: true, paused: true };

  const message = input.message != null ? String(input.message).slice(0, 500) : undefined;
  let durationMs = input.durationMs != null && Number.isFinite(Number(input.durationMs)) ? Math.max(0, Number(input.durationMs)) : undefined;
  if (durationMs === undefined && kind !== 'start' && hb.lastStartAt && now.getTime() - new Date(hb.lastStartAt).getTime() < 24 * 60 * MIN) {
    durationMs = now.getTime() - new Date(hb.lastStartAt).getTime();
  }
  await MonitorHeartbeatPing.create({
    taskflowOrganizationId: hb.taskflowOrganizationId,
    projectId: hb.projectId,
    heartbeatId: hb._id,
    kind,
    durationMs,
    message,
    timestamp: now,
  });
  if (kind === 'start') {
    await MonitorHeartbeat.updateOne({ _id: hb._id }, { $set: { lastStartAt: now, lastPingAt: now } });
    return { ok: true };
  }
  const due = nextDue(hb.schedule, now);
  const $set: Record<string, unknown> = { lastPingAt: now, nextDueAt: due, lastDurationMs: durationMs ?? null, status: kind === 'fail' ? 'failed' : 'up' };
  if (kind === 'fail') $set.lastFailAt = now;
  else $set.lastSuccessAt = now;
  await MonitorHeartbeat.updateOne({ _id: hb._id }, { $set });
  if (kind === 'fail') raise(hb, 'failed', message ? `${hb.name} reported a failure: ${message}` : `${hb.name} reported a failure`);
  else if (hb.status === 'late' || hb.status === 'failed') raise(hb, 'recovered', `${hb.name} is running again`);
  return { ok: true };
}

/** Marks late heartbeats and counts missed runs. Called by the uptime scheduler. */
export async function checkLateHeartbeats(now = new Date()) {
  const candidates = (await MonitorHeartbeat.find({ enabled: true, nextDueAt: { $lte: now } })
    .limit(100)
    .lean()) as unknown as Array<HeartbeatDoc & { missedRuns?: number }>;
  for (const hb of candidates) {
    if (!hb.nextDueAt) continue;
    const { missed, nextDueAt } = countMissed(hb.schedule, new Date(hb.nextDueAt), hb.graceMinutes ?? 5, now);
    if (!missed) continue;
    const firstMiss = new Date(hb.nextDueAt);
    await MonitorHeartbeat.updateOne(
      { _id: hb._id, nextDueAt: hb.nextDueAt },
      { $set: { nextDueAt, status: 'late' }, $inc: { missedRuns: missed } }
    );
    await MonitorHeartbeatPing.create({
      taskflowOrganizationId: hb.taskflowOrganizationId,
      projectId: hb.projectId,
      heartbeatId: hb._id,
      kind: 'missed',
      message: `${missed} run${missed === 1 ? '' : 's'} missed, first due ${firstMiss.toISOString()}`,
      timestamp: now,
    });
    if (hb.status !== 'late') raise(hb, 'late', `${hb.name} did not check in. It was due ${firstMiss.toUTCString()} (${hb.graceMinutes ?? 5} min grace).`);
  }
}

function normalize(input: Record<string, unknown>, partial: boolean) {
  const out: Record<string, unknown> = {};
  if (!partial || input.name !== undefined) {
    const name = String(input.name ?? '').trim().slice(0, 120);
    if (!name) throw new ApiError(400, 'Name is required');
    out.name = name;
  }
  if (!partial || input.schedule !== undefined) {
    const raw = (input.schedule && typeof input.schedule === 'object' ? input.schedule : {}) as Record<string, unknown>;
    const schedule: HeartbeatSchedule =
      raw.type === 'cron'
        ? { type: 'cron', cron: String(raw.cron ?? '').trim(), timezone: raw.timezone ? String(raw.timezone) : 'UTC' }
        : { type: 'interval', intervalMinutes: Number(raw.intervalMinutes ?? 60) };
    const problem = scheduleProblem(schedule);
    if (problem) throw new ApiError(400, problem);
    out.schedule = schedule;
  }
  if (!partial || input.graceMinutes !== undefined) {
    const g = Number(input.graceMinutes ?? 5);
    if (!Number.isInteger(g) || g < 0 || g > 24 * 60) throw new ApiError(400, 'Grace period is 0 to 1440 minutes');
    out.graceMinutes = g;
  }
  if (input.enabled !== undefined) out.enabled = input.enabled !== false;
  for (const k of ['environmentId', 'appId'] as const) {
    if (input[k] !== undefined) out[k] = input[k] && mongoose.Types.ObjectId.isValid(String(input[k])) ? new mongoose.Types.ObjectId(String(input[k])) : null;
  }
  return out;
}

function view<T extends { token?: string }>(doc: T) {
  return { ...doc, pingPath: doc.token ? pingPath(doc.token) : undefined };
}

export async function listHeartbeats(workspaceId: string | null | undefined, projectId: string) {
  const orgId = requireWorkspaceId(workspaceId);
  await assertProjectInWorkspace(projectId, orgId);
  const rows = await MonitorHeartbeat.find({ taskflowOrganizationId: toOrgOid(orgId), projectId }).sort({ name: 1 }).lean();
  return rows.map(view);
}

export async function createHeartbeat(workspaceId: string | null | undefined, projectId: string, input: Record<string, unknown>) {
  const orgId = requireWorkspaceId(workspaceId);
  await assertProjectInWorkspace(projectId, orgId);
  const body = normalize(input, false);
  const now = new Date();
  const doc = await MonitorHeartbeat.create({
    taskflowOrganizationId: toOrgOid(orgId),
    projectId,
    ...body,
    token: newPingToken(),
    status: 'new',
    nextDueAt: nextDue(body.schedule as HeartbeatSchedule, now),
  });
  return view(doc.toObject());
}

export async function updateHeartbeat(workspaceId: string | null | undefined, projectId: string, id: string, input: Record<string, unknown>) {
  const orgId = requireWorkspaceId(workspaceId);
  await assertProjectInWorkspace(projectId, orgId);
  const body = normalize(input, true);
  const filter = { _id: id, taskflowOrganizationId: toOrgOid(orgId), projectId };
  const existing = await MonitorHeartbeat.findOne(filter).lean();
  if (!existing) throw new ApiError(404, 'Heartbeat not found');
  if (body.schedule) {
    const from = (existing.lastSuccessAt as Date | undefined) ?? new Date();
    body.nextDueAt = nextDue(body.schedule as HeartbeatSchedule, new Date(Math.max(from.getTime(), Date.now() - 60_000)));
  }
  if (input.rotateToken === true) body.token = newPingToken();
  const doc = await MonitorHeartbeat.findOneAndUpdate(filter, { $set: body }, { new: true }).lean();
  return view(doc!);
}

export async function deleteHeartbeat(workspaceId: string | null | undefined, projectId: string, id: string) {
  const orgId = requireWorkspaceId(workspaceId);
  await assertProjectInWorkspace(projectId, orgId);
  const res = await MonitorHeartbeat.deleteOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId), projectId });
  if (!res.deletedCount) throw new ApiError(404, 'Heartbeat not found');
  await MonitorHeartbeatPing.deleteMany({ heartbeatId: id });
  return { ok: true };
}

export async function listHeartbeatPings(workspaceId: string | null | undefined, projectId: string, id: string) {
  const orgId = requireWorkspaceId(workspaceId);
  await assertProjectInWorkspace(projectId, orgId);
  return MonitorHeartbeatPing.find({ taskflowOrganizationId: toOrgOid(orgId), projectId, heartbeatId: id }).sort({ timestamp: -1 }).limit(100).lean();
}
