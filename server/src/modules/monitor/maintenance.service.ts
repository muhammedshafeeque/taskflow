import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { MonitorApp, MonitorEnvironment, MonitorMaintenanceWindow, MonitorUptimeCheck } from './monitor.models';
import { assertProjectInWorkspace } from './setup.service';

/**
 * Maintenance windows (AUT-433). A window covers a project, or one environment, app or uptime check in it, for a
 * start and end that can repeat daily or weekly. While it is open, alerts and on-call pages are held, and uptime
 * samples are marked so they don't count against uptime, SLOs or outages. A deploy script can open one for N minutes
 * with the app's key. When an occurrence ends, the uptime checks it covered run again at once, so anything still
 * failing alerts as normal. Windows marked for it show as planned maintenance on the status pages of their checks.
 */

export const MAINTENANCE_REPEATS = ['none', 'daily', 'weekly'] as const;
export type MaintenanceRepeat = (typeof MAINTENANCE_REPEATS)[number];

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const PERIOD: Record<MaintenanceRepeat, number> = { none: 0, daily: DAY, weekly: 7 * DAY };
/** The longest single occurrence. */
export const MAX_WINDOW_MINUTES = 7 * 24 * 60;

export type WindowLike = {
  _id?: unknown;
  projectId?: unknown;
  environmentId?: unknown;
  appId?: unknown;
  checkId?: unknown;
  startsAt: Date | string;
  endsAt: Date | string;
  repeat?: string | null;
  repeatUntil?: Date | string | null;
  skippedStarts?: Array<Date | string> | null;
};

export type MaintenanceScope = { environmentId?: string; appId?: string; checkId?: string };

const ms = (d: Date | string) => new Date(d).getTime();
const periodOf = (w: WindowLike) => PERIOD[(w.repeat as MaintenanceRepeat) in PERIOD ? (w.repeat as MaintenanceRepeat) : 'none'];
const skipped = (w: WindowLike, start: number) => (w.skippedStarts ?? []).some((s) => ms(s) === start);

/** The occurrence open at `at`, if any. */
export function occurrenceAt(w: WindowLike, at: Date | number): { start: Date; end: Date } | null {
  const t = typeof at === 'number' ? at : at.getTime();
  const s0 = ms(w.startsAt);
  const len = ms(w.endsAt) - s0;
  if (len <= 0 || t < s0) return null;
  const period = periodOf(w);
  const k = period ? Math.floor((t - s0) / period) : 0;
  const start = s0 + k * period;
  if (w.repeatUntil && start > ms(w.repeatUntil)) return null;
  if (t >= start + len || skipped(w, start)) return null;
  return { start: new Date(start), end: new Date(start + len) };
}

/** The next occurrence that has not ended by `at` (the open one, or the next to start). */
export function nextOccurrence(w: WindowLike, at: Date | number): { start: Date; end: Date } | null {
  const t = typeof at === 'number' ? at : at.getTime();
  const s0 = ms(w.startsAt);
  const len = ms(w.endsAt) - s0;
  if (len <= 0) return null;
  const period = periodOf(w);
  if (!period) return t < s0 + len && !skipped(w, s0) ? { start: new Date(s0), end: new Date(s0 + len) } : null;
  let k = t <= s0 ? 0 : Math.floor((t - s0) / period);
  for (let i = 0; i < 3; i++, k++) {
    const start = s0 + k * period;
    if (w.repeatUntil && start > ms(w.repeatUntil)) return null;
    if (start + len > t && !skipped(w, start)) return { start: new Date(start), end: new Date(start + len) };
  }
  return null;
}

/** The end of the latest occurrence that ended at or before `at`. */
export function lastEndedAt(w: WindowLike, at: Date | number): Date | null {
  const t = typeof at === 'number' ? at : at.getTime();
  const s0 = ms(w.startsAt);
  const len = ms(w.endsAt) - s0;
  if (len <= 0 || t < s0 + len) return null;
  const period = periodOf(w);
  let k = period ? Math.floor((t - s0 - len) / period) : 0;
  if (w.repeatUntil && period) k = Math.min(k, Math.floor((ms(w.repeatUntil) - s0) / period));
  return k < 0 ? null : new Date(s0 + k * period + len);
}

/** A window for the whole project covers everything in it; a narrower one only its environment, app or check. */
export function windowCovers(w: WindowLike, scope: MaintenanceScope): boolean {
  if (w.environmentId && String(w.environmentId) !== String(scope.environmentId ?? '')) return false;
  if (w.appId && String(w.appId) !== String(scope.appId ?? '')) return false;
  if (w.checkId && String(w.checkId) !== String(scope.checkId ?? '')) return false;
  return true;
}

// ── Lookups, with a short cache so ingest doesn't query on every event ──────

type CachedWindow = WindowLike & { _id: mongoose.Types.ObjectId; reason: string };
const cache = new Map<string, { at: number; windows: CachedWindow[] }>();
const CACHE_MS = 15_000;

export function clearMaintenanceCache(projectId?: string) {
  if (projectId) cache.delete(String(projectId));
  else cache.clear();
}

async function projectWindows(projectId: string, now: number): Promise<CachedWindow[]> {
  const hit = cache.get(projectId);
  if (hit && now - hit.at < CACHE_MS) return hit.windows;
  if (!mongoose.Types.ObjectId.isValid(projectId)) return [];
  const windows = (await MonitorMaintenanceWindow.find({
    projectId: new mongoose.Types.ObjectId(projectId),
    $or: [{ repeat: { $in: ['daily', 'weekly'] } }, { endsAt: { $gte: new Date(now - MIN) } }],
  })
    .select('projectId environmentId appId checkId startsAt endsAt repeat repeatUntil skippedStarts reason')
    .lean()) as unknown as CachedWindow[];
  cache.set(projectId, { at: now, windows });
  return windows;
}

/** The open window that covers this scope, if any. */
export async function activeMaintenance(projectId: string, scope: MaintenanceScope = {}, at = new Date()) {
  const windows = await projectWindows(String(projectId), at.getTime());
  return windows.find((w) => windowCovers(w, scope) && occurrenceAt(w, at)) ?? null;
}

/** True when an alert for this scope is held by a window; counts it on the window. */
export async function holdForMaintenance(projectId: string, scope: MaintenanceScope, at = new Date()): Promise<boolean> {
  const w = await activeMaintenance(projectId, scope, at).catch(() => null);
  if (!w) return false;
  void MonitorMaintenanceWindow.updateOne({ _id: w._id }, { $inc: { heldAlerts: 1 } }).catch(() => undefined);
  return true;
}

// ── Input ───────────────────────────────────────────────────────────────

const oidOrUndef = (v: unknown, what: string) => {
  if (v === undefined || v === null || v === '') return undefined;
  if (!mongoose.Types.ObjectId.isValid(String(v))) throw new ApiError(400, `Invalid ${what}`);
  return new mongoose.Types.ObjectId(String(v));
};

const dateOrUndef = (v: unknown, what: string) => {
  if (v === undefined || v === null || v === '') return undefined;
  const d = new Date(String(v));
  if (Number.isNaN(d.getTime())) throw new ApiError(400, `Invalid ${what}`);
  return d;
};

export function clampMinutes(v: unknown, fallback = 30): number {
  const n = Number(v);
  return Math.min(MAX_WINDOW_MINUTES, Math.max(1, Number.isFinite(n) ? Math.round(n) : fallback));
}

export type MaintenanceInput = {
  reason: string;
  startsAt: Date;
  endsAt: Date;
  repeat: MaintenanceRepeat;
  repeatUntil?: Date;
  environmentId?: mongoose.Types.ObjectId;
  appId?: mongoose.Types.ObjectId;
  checkId?: mongoose.Types.ObjectId;
  showOnStatusPage: boolean;
};

/** Start and end, or a start (default now) and a number of minutes. */
export function normalizeMaintenance(input: Record<string, unknown>, now = new Date()): MaintenanceInput {
  const reason = String(input.reason ?? '').trim().slice(0, 300);
  if (!reason) throw new ApiError(400, 'Say what the maintenance is for');
  const startsAt = dateOrUndef(input.startsAt, 'start') ?? now;
  const endsAt = dateOrUndef(input.endsAt, 'end') ?? new Date(startsAt.getTime() + clampMinutes(input.minutes) * MIN);
  const len = endsAt.getTime() - startsAt.getTime();
  if (len <= 0) throw new ApiError(400, 'The window must end after it starts');
  if (len > MAX_WINDOW_MINUTES * MIN) throw new ApiError(400, 'A window can last at most 7 days');
  const repeat = (MAINTENANCE_REPEATS as readonly string[]).includes(String(input.repeat)) ? (String(input.repeat) as MaintenanceRepeat) : 'none';
  if (repeat !== 'none' && len >= PERIOD[repeat]) throw new ApiError(400, `A ${repeat} window must be shorter than a ${repeat === 'daily' ? 'day' : 'week'}`);
  const repeatUntil = repeat === 'none' ? undefined : dateOrUndef(input.repeatUntil, 'repeat end');
  if (repeatUntil && repeatUntil < startsAt) throw new ApiError(400, 'The repeat must end after the first window starts');
  return {
    reason,
    startsAt,
    endsAt,
    repeat,
    repeatUntil,
    environmentId: oidOrUndef(input.environmentId, 'environment'),
    appId: oidOrUndef(input.appId, 'app'),
    checkId: oidOrUndef(input.checkId, 'uptime check'),
    showOnStatusPage: input.showOnStatusPage !== false,
  };
}

/** The environment, app and check must be in the project. */
async function assertScopeInProject(projectId: mongoose.Types.ObjectId, b: MaintenanceInput) {
  const [env, app, check] = await Promise.all([
    b.environmentId ? MonitorEnvironment.exists({ _id: b.environmentId, projectId }) : true,
    b.appId ? MonitorApp.exists({ _id: b.appId, projectId }) : true,
    b.checkId ? MonitorUptimeCheck.exists({ _id: b.checkId, projectId }) : true,
  ]);
  if (!env) throw new ApiError(400, 'That environment is not in this project');
  if (!app) throw new ApiError(400, 'That app is not in this project');
  if (!check) throw new ApiError(400, 'That uptime check is not in this project');
}

// ── Staff routes ────────────────────────────────────────────────────────

export function describeWindow(w: WindowLike & Record<string, unknown>, now = new Date()) {
  const open = occurrenceAt(w, now);
  const next = nextOccurrence(w, now);
  return {
    ...w,
    _id: String(w._id),
    state: open ? 'active' : next ? 'scheduled' : 'ended',
    current: open ? { start: open.start, end: open.end } : null,
    next: next && !open ? { start: next.start, end: next.end } : null,
  };
}

export async function listMaintenance(workspaceId: string | null | undefined, projectId: string, now = new Date()) {
  const orgId = requireWorkspaceId(workspaceId);
  await assertProjectInWorkspace(projectId, orgId);
  const rows = await MonitorMaintenanceWindow.find({ taskflowOrganizationId: toOrgOid(orgId), projectId: new mongoose.Types.ObjectId(projectId) })
    .sort({ startsAt: -1 })
    .limit(200)
    .lean();
  const all = rows.map((w) => describeWindow(w as never, now));
  return {
    active: all.filter((w) => w.state === 'active'),
    scheduled: all.filter((w) => w.state === 'scheduled').sort((a, b) => +new Date(a.next!.start) - +new Date(b.next!.start)),
    ended: all.filter((w) => w.state === 'ended').slice(0, 50),
  };
}

export async function createMaintenance(workspaceId: string | null | undefined, projectId: string, input: Record<string, unknown>, userId?: string) {
  const project = await assertProjectInWorkspace(projectId, requireWorkspaceId(workspaceId));
  const pid = new mongoose.Types.ObjectId(projectId);
  const body = normalizeMaintenance(input);
  await assertScopeInProject(pid, body);
  const doc = await MonitorMaintenanceWindow.create({
    taskflowOrganizationId: (project as { taskflowOrganizationId: unknown }).taskflowOrganizationId,
    projectId: pid,
    ...body,
    source: 'ui',
    ...(userId && mongoose.Types.ObjectId.isValid(userId) ? { createdBy: userId } : {}),
  });
  clearMaintenanceCache(projectId);
  return describeWindow(doc.toObject() as never);
}

export async function updateMaintenance(workspaceId: string | null | undefined, projectId: string, id: string, input: Record<string, unknown>) {
  await assertProjectInWorkspace(projectId, requireWorkspaceId(workspaceId));
  const pid = new mongoose.Types.ObjectId(projectId);
  const body = normalizeMaintenance(input);
  await assertScopeInProject(pid, body);
  const unset = Object.fromEntries((['environmentId', 'appId', 'checkId', 'repeatUntil'] as const).filter((k) => !body[k]).map((k) => [k, 1]));
  const set = Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined));
  const doc = await MonitorMaintenanceWindow.findOneAndUpdate(
    { _id: id, projectId: pid },
    { $set: { ...set, skippedStarts: [] }, ...(Object.keys(unset).length ? { $unset: unset } : {}) },
    { new: true }
  ).lean();
  if (!doc) throw new ApiError(404, 'Maintenance window not found');
  clearMaintenanceCache(projectId);
  return describeWindow(doc as never);
}

/** Ends the open occurrence now: a one-off window is cut short, a repeating one skips this occurrence. */
async function endWindowDoc(w: WindowLike & { _id: unknown }, now: Date) {
  const open = occurrenceAt(w, now);
  if (!open) return false;
  if (periodOf(w)) {
    await MonitorMaintenanceWindow.updateOne({ _id: w._id }, { $addToSet: { skippedStarts: open.start } });
  } else {
    await MonitorMaintenanceWindow.updateOne({ _id: w._id }, { $set: { endsAt: now } });
  }
  await rerunChecks(w);
  return true;
}

export async function endMaintenance(workspaceId: string | null | undefined, projectId: string, id: string, now = new Date()) {
  await assertProjectInWorkspace(projectId, requireWorkspaceId(workspaceId));
  const w = await MonitorMaintenanceWindow.findOne({ _id: id, projectId: new mongoose.Types.ObjectId(projectId) }).lean();
  if (!w) throw new ApiError(404, 'Maintenance window not found');
  if (!(await endWindowDoc(w as never, now))) throw new ApiError(400, 'This window is not open now');
  clearMaintenanceCache(projectId);
  return { ok: true };
}

export async function deleteMaintenance(workspaceId: string | null | undefined, projectId: string, id: string) {
  await assertProjectInWorkspace(projectId, requireWorkspaceId(workspaceId));
  const w = await MonitorMaintenanceWindow.findOneAndDelete({ _id: id, projectId: new mongoose.Types.ObjectId(projectId) }).lean();
  if (!w) throw new ApiError(404, 'Maintenance window not found');
  clearMaintenanceCache(projectId);
  if (occurrenceAt(w as never, new Date())) await rerunChecks(w as never);
  return { ok: true };
}

// ── Deploy scripts (app key) ────────────────────────────────────────────

type KeyedApp = { _id: unknown; taskflowOrganizationId: unknown; projectId: unknown; environmentId: unknown };

/**
 * `POST /api/monitor/ingest/maintenance` with the app's key. `{ minutes, reason, scope }` opens a window now for the
 * app, its environment (default) or the whole project; `{ action: "end" }` ends the windows this app's key opened.
 */
export async function maintenanceFromKey(app: KeyedApp, body: Record<string, unknown>, now = new Date()) {
  const projectId = String(app.projectId);
  if (String(body.action ?? 'start') === 'end') {
    const open = await MonitorMaintenanceWindow.find({ projectId: app.projectId, createdByAppId: app._id, source: 'api', endsAt: { $gt: now } }).lean();
    let ended = 0;
    for (const w of open) if (await endWindowDoc(w as never, now)) ended++;
    clearMaintenanceCache(projectId);
    return { ok: true, ended };
  }
  const scope = ['app', 'environment', 'project'].includes(String(body.scope)) ? String(body.scope) : 'environment';
  const minutes = clampMinutes(body.minutes);
  const reason = String(body.reason ?? '').trim().slice(0, 300) || 'Deploy';
  const doc = await MonitorMaintenanceWindow.create({
    taskflowOrganizationId: app.taskflowOrganizationId,
    projectId: app.projectId,
    ...(scope !== 'project' ? { environmentId: app.environmentId } : {}),
    ...(scope === 'app' ? { appId: app._id } : {}),
    reason,
    startsAt: now,
    endsAt: new Date(now.getTime() + minutes * MIN),
    repeat: 'none',
    // A deploy is short and routine, so it stays off public status pages unless asked.
    showOnStatusPage: body.showOnStatusPage === true,
    source: 'api',
    createdByAppId: app._id,
  });
  clearMaintenanceCache(projectId);
  return { ok: true, id: String(doc._id), startsAt: doc.startsAt, endsAt: doc.endsAt, scope };
}

// ── When an occurrence ends ─────────────────────────────────────────────

/** Runs the uptime checks a window covered on the next scheduler pass, so a check still failing alerts. */
async function rerunChecks(w: WindowLike) {
  const filter: Record<string, unknown> = { projectId: w.projectId, enabled: true };
  if (w.checkId) filter._id = w.checkId;
  if (w.environmentId) filter.environmentId = w.environmentId;
  if (w.appId) filter.appId = w.appId;
  await MonitorUptimeCheck.updateMany(filter, { $set: { nextRunAt: new Date() } });
}

/** Called by the uptime scheduler: re-runs checks for occurrences that ended since the last pass. */
export async function handleEndedWindows(now = new Date()) {
  const since = new Date(now.getTime() - 2 * DAY);
  const windows = await MonitorMaintenanceWindow.find({
    $or: [{ repeat: { $in: ['daily', 'weekly'] } }, { endsAt: { $gte: since, $lte: now } }],
  })
    .limit(500)
    .lean();
  let handled = 0;
  for (const w of windows) {
    const ended = lastEndedAt(w as never, now);
    if (!ended || ended < since) continue;
    if (w.lastEndHandledAt && new Date(w.lastEndHandledAt) >= ended) continue;
    const claimed = await MonitorMaintenanceWindow.updateOne(
      { _id: w._id, $or: [{ lastEndHandledAt: { $exists: false } }, { lastEndHandledAt: { $lt: ended } }] },
      { $set: { lastEndHandledAt: ended } }
    );
    if (!claimed.modifiedCount) continue;
    await rerunChecks(w as never);
    clearMaintenanceCache(String(w.projectId));
    handled++;
  }
  return handled;
}

// ── Status pages ────────────────────────────────────────────────────────

/** Open and coming (next 7 days) windows marked for status pages that cover any of these checks. */
export async function maintenanceForChecks(
  checks: Array<{ _id: unknown; name?: string; projectId?: unknown; environmentId?: unknown; appId?: unknown }>,
  now = new Date()
) {
  const projectIds = [...new Set(checks.map((c) => String(c.projectId ?? '')).filter((id) => mongoose.Types.ObjectId.isValid(id)))];
  if (!projectIds.length) return { items: [] as Array<{ reason: string; start: Date; end: Date; active: boolean; components: string[] }>, underMaintenance: new Set<string>() };
  const horizon = now.getTime() + 7 * DAY;
  const windows = await MonitorMaintenanceWindow.find({
    projectId: { $in: projectIds.map((id) => new mongoose.Types.ObjectId(id)) },
    showOnStatusPage: true,
    $or: [{ repeat: { $in: ['daily', 'weekly'] } }, { endsAt: { $gt: now } }],
  }).lean();
  const items: Array<{ reason: string; start: Date; end: Date; active: boolean; components: string[] }> = [];
  const underMaintenance = new Set<string>();
  for (const w of windows) {
    const next = nextOccurrence(w as never, now);
    if (!next || next.start.getTime() > horizon) continue;
    const covered = checks.filter(
      (c) => String(c.projectId) === String(w.projectId) && windowCovers(w as never, { environmentId: c.environmentId ? String(c.environmentId) : undefined, appId: c.appId ? String(c.appId) : undefined, checkId: String(c._id) })
    );
    if (!covered.length) continue;
    const active = next.start.getTime() <= now.getTime();
    if (active) for (const c of covered) underMaintenance.add(String(c._id));
    items.push({ reason: w.reason, start: next.start, end: next.end, active, components: covered.map((c) => c.name ?? '').filter(Boolean) });
  }
  items.sort((a, b) => a.start.getTime() - b.start.getTime());
  return { items, underMaintenance };
}
