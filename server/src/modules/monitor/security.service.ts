import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { MonitorApp, MonitorAuthEvent, MonitorAuthProfile, MonitorHttpCall, MonitorSecurityFlag } from './monitor.models';
import { assertProjectInWorkspace } from './setup.service';
import { evaluateMonitorAlerts } from './alert.service';

/**
 * Security monitoring for client apps (AUT-434). Apps send sign-in events to `/api/monitor/ingest/auth` (or as
 * custom events named `auth.login_success`, `auth.login_failure`, `auth.password_reset`) with the user id, IP and
 * user agent, and may send the caller's IP on incoming HTTP calls. Monitor flags repeated failed logins per user or
 * IP, a sign-in from a country or IP range the user has not used before, and bursts of 401/403 from one IP. Each
 * has an alert trigger with its own thresholds; the Security view lists the flags per app.
 */

export const AUTH_EVENTS = ['login_success', 'login_failure', 'password_reset'] as const;
export type AuthEventKind = (typeof AUTH_EVENTS)[number];

/** Thresholds for the Security view's flags; alert rules set their own. */
export const SECURITY_DEFAULTS = {
  failedLoginsPerUser: { count: 5, windowMinutes: 10 },
  failedLoginsPerIp: { count: 10, windowMinutes: 10 },
  deniedPerIp: { count: 30, windowMinutes: 5 },
} as const;

const MIN = 60_000;
const MAX_KNOWN = 50;

const clean = (v: unknown, n: number) => (v === undefined || v === null || String(v).trim() === '' ? undefined : String(v).trim().slice(0, n));

/** An IP without its IPv4-mapped prefix or port, or undefined if it isn't one. */
export function normalizeIp(raw: unknown): string | undefined {
  let s = clean(raw, 100)?.toLowerCase();
  if (!s) return undefined;
  // First address of a forwarded-for list.
  s = s.split(',')[0].trim();
  if (s.startsWith('::ffff:') && s.includes('.')) s = s.slice(7);
  const v4 = s.match(/^(\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?$/);
  if (v4) return v4[1].split('.').every((o) => Number(o) <= 255) ? v4[1] : undefined;
  const v6 = s.replace(/^\[|\](?::\d+)?$/g, '');
  return /^[0-9a-f:]{2,39}$/.test(v6) && v6.includes(':') ? v6 : undefined;
}

/** The range an IP is in: /24 for IPv4, /48 for IPv6. */
export function ipRange(ip: string | undefined): string | undefined {
  if (!ip) return undefined;
  if (ip.includes('.')) return `${ip.split('.').slice(0, 3).join('.')}.0/24`;
  const [head] = ip.split('::');
  const parts = (head ?? '').split(':').filter(Boolean);
  const full = ip.includes('::') ? [...parts, '0', '0', '0'].slice(0, 3) : ip.split(':').slice(0, 3);
  return `${full.map((p) => p || '0').join(':')}::/48`;
}

export function authEventOf(raw: unknown): AuthEventKind | null {
  const s = String(raw ?? '').trim().toLowerCase().replace(/^auth\./, '');
  const alias: Record<string, AuthEventKind> = {
    login_success: 'login_success',
    login: 'login_success',
    success: 'login_success',
    login_failure: 'login_failure',
    login_failed: 'login_failure',
    failure: 'login_failure',
    failed: 'login_failure',
    password_reset: 'password_reset',
  };
  return alias[s] ?? null;
}

/** Whether a sign-in from here is new for a user who has signed in before. Country wins over IP range. */
export function newLocation(
  profile: { countries?: string[]; ranges?: string[]; successes?: number } | null,
  at: { country?: string; range?: string }
): 'country' | 'ip_range' | null {
  if (!profile || !profile.successes) return null;
  if (at.country && (profile.countries ?? []).length && !(profile.countries ?? []).includes(at.country)) return 'country';
  if (at.range && (profile.ranges ?? []).length && !(profile.ranges ?? []).includes(at.range)) return 'ip_range';
  return null;
}

type KeyedApp = { _id: unknown; taskflowOrganizationId: unknown; projectId: unknown; environmentId: unknown };

/** Opens a flag, or adds to the open one for the same app, kind and user or IP. */
async function raiseFlag(
  app: KeyedApp,
  f: { kind: string; key: string; userId?: string; ip?: string; country?: string; count: number; windowMinutes?: number; detail: string },
  now: Date
) {
  const recent = new Date(now.getTime() - Math.max(30, (f.windowMinutes ?? 30) * 3) * MIN);
  const open = await MonitorSecurityFlag.findOneAndUpdate(
    { appId: app._id, kind: f.kind, key: f.key, status: 'open', lastAt: { $gte: recent } },
    { $set: { lastAt: now, count: f.count, detail: f.detail, ...(f.ip ? { ip: f.ip } : {}), ...(f.country ? { country: f.country } : {}) } },
    { new: true }
  ).lean();
  if (open) return { created: false };
  await MonitorSecurityFlag.create({
    taskflowOrganizationId: app.taskflowOrganizationId,
    projectId: app.projectId,
    environmentId: app.environmentId,
    appId: app._id,
    ...f,
    firstAt: now,
    lastAt: now,
  });
  return { created: true };
}

const alertBase = (app: KeyedApp) => ({
  kind: 'auth' as const,
  orgId: String(app.taskflowOrganizationId),
  projectId: String(app.projectId),
  environmentId: app.environmentId ? String(app.environmentId) : undefined,
  appId: String(app._id),
});

/** A sign-in event from a client app. */
export async function recordAuthEvent(app: KeyedApp, body: Record<string, unknown>, now = new Date()) {
  const event = authEventOf(body.event ?? body.type ?? body.name);
  if (!event) throw new ApiError(400, 'event must be login_success, login_failure or password_reset');
  const userId = clean(body.userId ?? body.user ?? body.email, 200);
  const ip = normalizeIp(body.ip ?? body.ipAddress);
  const range = ipRange(ip);
  const country = clean(body.country, 2)?.toUpperCase();
  const userAgent = clean(body.userAgent, 500);
  await MonitorAuthEvent.create({
    taskflowOrganizationId: app.taskflowOrganizationId,
    projectId: app.projectId,
    environmentId: app.environmentId,
    appId: app._id,
    event,
    userId,
    ip,
    ipRange: range,
    country,
    userAgent,
    reason: clean(body.reason, 200),
    timestamp: now,
  });
  const fields = { authEvent: event, userId: userId ?? '', ip: ip ?? '', country: country ?? '', message: `${event.replace('_', ' ')}${userId ? ` for ${userId}` : ''}${ip ? ` from ${ip}` : ''}` };

  if (event === 'login_failure') {
    const d = SECURITY_DEFAULTS;
    const [byUser, byIp] = await Promise.all([
      userId ? MonitorAuthEvent.countDocuments({ appId: app._id, userId, event, timestamp: { $gte: new Date(now.getTime() - d.failedLoginsPerUser.windowMinutes * MIN) } }) : 0,
      ip ? MonitorAuthEvent.countDocuments({ appId: app._id, ip, event, timestamp: { $gte: new Date(now.getTime() - d.failedLoginsPerIp.windowMinutes * MIN) } }) : 0,
    ]);
    if (userId && byUser >= d.failedLoginsPerUser.count) {
      await raiseFlag(app, { kind: 'failed_logins_user', key: userId, userId, ip, count: byUser, windowMinutes: d.failedLoginsPerUser.windowMinutes, detail: `${byUser} failed logins for ${userId} in ${d.failedLoginsPerUser.windowMinutes} minutes` }, now);
    }
    if (ip && byIp >= d.failedLoginsPerIp.count) {
      await raiseFlag(app, { kind: 'failed_logins_ip', key: ip, userId, ip, count: byIp, windowMinutes: d.failedLoginsPerIp.windowMinutes, detail: `${byIp} failed logins from ${ip} in ${d.failedLoginsPerIp.windowMinutes} minutes` }, now);
    }
    evaluateMonitorAlerts({ ...alertBase(app), fields });
    return { ok: true, event };
  }

  if (event === 'login_success' && userId) {
    const add: Record<string, string> = {};
    if (country) add.countries = country;
    if (range) add.ranges = range;
    const before = await MonitorAuthProfile.findOneAndUpdate(
      { appId: app._id, userId },
      {
        $setOnInsert: { taskflowOrganizationId: app.taskflowOrganizationId, projectId: app.projectId },
        $set: { lastSeen: now },
        $inc: { successes: 1 },
        ...(Object.keys(add).length ? { $addToSet: add } : {}),
      },
      { upsert: true, new: false }
    ).lean();
    // Keep only the latest places a user signed in from.
    if (before && ((before.countries?.length ?? 0) >= MAX_KNOWN || (before.ranges?.length ?? 0) >= MAX_KNOWN)) {
      await MonitorAuthProfile.updateOne({ appId: app._id, userId }, { $push: { countries: { $each: [], $slice: -MAX_KNOWN }, ranges: { $each: [], $slice: -MAX_KNOWN } } });
    }
    const where = newLocation(before, { country, range });
    if (where) {
      const detail = where === 'country' ? `${userId} signed in from ${country}, a new country for them` : `${userId} signed in from ${range}, a new IP range for them`;
      await raiseFlag(app, { kind: where === 'country' ? 'new_country' : 'new_ip_range', key: `${userId}|${where === 'country' ? country : range}`, userId, ip, country, count: 1, detail }, now);
      evaluateMonitorAlerts({ ...alertBase(app), fields: { ...fields, newLocation: where, message: detail } });
    }
    return { ok: true, event };
  }

  evaluateMonitorAlerts({ ...alertBase(app), fields });
  return { ok: true, event };
}

/** After an incoming HTTP call with a 401 or 403: flags a burst from one IP. */
export async function noteDeniedCall(app: KeyedApp, call: { ip?: string; status?: number; direction?: string }, now = new Date()) {
  if (!call.ip || call.direction !== 'in' || (call.status !== 401 && call.status !== 403)) return;
  const d = SECURITY_DEFAULTS.deniedPerIp;
  const count = await MonitorHttpCall.countDocuments({ appId: app._id, ip: call.ip, direction: 'in', status: { $in: [401, 403] }, timestamp: { $gte: new Date(now.getTime() - d.windowMinutes * MIN) } });
  if (count >= d.count) {
    await raiseFlag(app, { kind: 'http_denied_burst', key: call.ip, ip: call.ip, count, windowMinutes: d.windowMinutes, detail: `${count} responses of 401 or 403 to ${call.ip} in ${d.windowMinutes} minutes` }, now);
  }
}

// ── Alert rule checks ───────────────────────────────────────────────────

/** security_failed_logins: failed logins for one user or from one IP within the rule's window. */
export async function failedLoginsMatch(c: Record<string, unknown>, ctx: { appId?: string; fields: Record<string, string> }, now = new Date()) {
  if (ctx.fields.authEvent !== 'login_failure' || !ctx.appId) return false;
  const per = ['user', 'ip', 'both'].includes(String(c.per)) ? String(c.per) : 'both';
  const minCount = Math.max(1, Number(c.minCount ?? 5));
  const since = new Date(now.getTime() - Math.max(1, Number(c.windowMinutes ?? 10)) * MIN);
  const appId = new mongoose.Types.ObjectId(ctx.appId);
  if (per !== 'ip' && ctx.fields.userId) {
    if ((await MonitorAuthEvent.countDocuments({ appId, userId: ctx.fields.userId, event: 'login_failure', timestamp: { $gte: since } })) >= minCount) return true;
  }
  if (per !== 'user' && ctx.fields.ip) {
    if ((await MonitorAuthEvent.countDocuments({ appId, ip: ctx.fields.ip, event: 'login_failure', timestamp: { $gte: since } })) >= minCount) return true;
  }
  return false;
}

/** security_new_location: a new country, IP range, or either. */
export function newLocationMatches(c: Record<string, unknown>, fields: Record<string, string>) {
  if (!fields.newLocation) return false;
  const kinds = Array.isArray(c.locationKinds) && c.locationKinds.length ? (c.locationKinds as unknown[]).map(String) : ['country', 'ip_range'];
  return kinds.includes(fields.newLocation);
}

/** security_http_burst: responses with the rule's statuses (default 401, 403) to one IP within its window. */
export async function deniedBurstMatch(c: Record<string, unknown>, ctx: { appId?: string; fields: Record<string, string> }, now = new Date()) {
  const statuses = Array.isArray(c.statuses) && c.statuses.length ? (c.statuses as unknown[]).map(Number).filter(Number.isFinite) : [401, 403];
  if (!ctx.fields.ip || ctx.fields.direction !== 'in' || !statuses.includes(Number(ctx.fields.status)) || !ctx.appId) return false;
  const minCount = Math.max(1, Number(c.minCount ?? 30));
  const since = new Date(now.getTime() - Math.max(1, Number(c.windowMinutes ?? 5)) * MIN);
  const n = await MonitorHttpCall.countDocuments({ appId: new mongoose.Types.ObjectId(ctx.appId), ip: ctx.fields.ip, direction: 'in', status: { $in: statuses }, timestamp: { $gte: since } });
  return n >= minCount;
}

// ── Security view ───────────────────────────────────────────────────────

export async function securityOverview(workspaceId: string | null | undefined, projectId: string, q: { appId?: string; hours?: string | number } = {}, now = new Date()) {
  const orgId = requireWorkspaceId(workspaceId);
  await assertProjectInWorkspace(projectId, orgId);
  const org = toOrgOid(orgId);
  const pid = new mongoose.Types.ObjectId(projectId);
  const hours = Math.min(24 * 90, Math.max(1, Number(q.hours) || 24));
  const since = new Date(now.getTime() - hours * 60 * MIN);
  const appFilter = q.appId && mongoose.Types.ObjectId.isValid(q.appId) ? { appId: new mongoose.Types.ObjectId(q.appId) } : {};
  const scope = { taskflowOrganizationId: org, projectId: pid, ...appFilter };
  const [apps, counts, flags, topIps] = await Promise.all([
    MonitorApp.find({ taskflowOrganizationId: org, projectId: pid }).select('_id name kind').lean(),
    MonitorAuthEvent.aggregate<{ _id: { appId: mongoose.Types.ObjectId; event: string }; n: number }>([
      { $match: { ...scope, timestamp: { $gte: since } } },
      { $group: { _id: { appId: '$appId', event: '$event' }, n: { $sum: 1 } } },
    ]),
    MonitorSecurityFlag.find({ ...scope, lastAt: { $gte: since } }).sort({ lastAt: -1 }).limit(200).lean(),
    MonitorAuthEvent.aggregate<{ _id: { appId: mongoose.Types.ObjectId; ip: string }; failures: number; users: string[]; last: Date }>([
      { $match: { ...scope, event: 'login_failure', ip: { $type: 'string' }, timestamp: { $gte: since } } },
      { $group: { _id: { appId: '$appId', ip: '$ip' }, failures: { $sum: 1 }, users: { $addToSet: '$userId' }, last: { $max: '$timestamp' } } },
      { $sort: { failures: -1 } },
      { $limit: 20 },
    ]),
  ]);
  const appName = new Map(apps.map((a) => [String(a._id), a.name]));
  const perApp = apps.map((a) => {
    const n = (event: string) => counts.find((c) => String(c._id.appId) === String(a._id) && c._id.event === event)?.n ?? 0;
    return {
      appId: String(a._id),
      app: a.name,
      logins: n('login_success'),
      failedLogins: n('login_failure'),
      passwordResets: n('password_reset'),
      openFlags: flags.filter((f) => String(f.appId) === String(a._id) && f.status === 'open').length,
    };
  });
  return {
    hours,
    defaults: SECURITY_DEFAULTS,
    apps: perApp,
    flags: flags.map((f) => ({ ...f, _id: String(f._id), appId: String(f.appId), app: appName.get(String(f.appId)) ?? '' })),
    topFailingIps: topIps.map((t) => ({ appId: String(t._id.appId), app: appName.get(String(t._id.appId)) ?? '', ip: t._id.ip, failures: t.failures, users: t.users.filter(Boolean).length, last: t.last })),
  };
}

export async function setFlagStatus(workspaceId: string | null | undefined, projectId: string, flagId: string, status: unknown) {
  const orgId = requireWorkspaceId(workspaceId);
  await assertProjectInWorkspace(projectId, orgId);
  if (status !== 'open' && status !== 'dismissed') throw new ApiError(400, 'status must be open or dismissed');
  if (!mongoose.Types.ObjectId.isValid(flagId)) throw new ApiError(404, 'Flag not found');
  const doc = await MonitorSecurityFlag.findOneAndUpdate({ _id: flagId, taskflowOrganizationId: toOrgOid(orgId), projectId: new mongoose.Types.ObjectId(projectId) }, { $set: { status } }, { new: true }).lean();
  if (!doc) throw new ApiError(404, 'Flag not found');
  return doc;
}
