/**
 * Mobile crash reporting (AUT-432).
 *
 * The React Native SDK (deploy/monitor-react-native) sends a session when the app starts or comes back after a
 * while, and crash reports (JS fatal errors, native crashes, Android ANRs) with the device, OS, app version, build
 * and free memory. A report can arrive on the next launch, with the time it happened. A fatal report marks its
 * session as crashed, which gives crash-free sessions and users per release; top crashes are split by device and OS.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { assertProjectInWorkspace } from './setup.service';
import { MonitorAppSession, MonitorErrorEvent, MonitorErrorGroup } from './monitor.models';

const DAY = 24 * 60 * 60 * 1000;
const str = (v: unknown, max = 200) => (v == null || v === '' ? undefined : String(v).slice(0, max));
const num = (v: unknown) => {
  const n = Number(v);
  return v == null || v === '' || !Number.isFinite(n) || n < 0 ? undefined : Math.round(n);
};
const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

export const ERROR_KINDS = ['unhandled', 'crash', 'anr'] as const;
export type ErrorKind = (typeof ERROR_KINDS)[number];

/** The kind of an error report: crash and anr as sent, anything else unhandled. */
export function errorKindOf(v: unknown): ErrorKind {
  return v === 'crash' || v === 'anr' ? v : 'unhandled';
}

/** Whether a report ended the app: crashes and ANRs always, others when the SDK says so. */
export function isFatal(kind: ErrorKind, fatal: unknown): boolean {
  return kind === 'crash' || kind === 'anr' || fatal === true || fatal === 'true';
}

export type DeviceInfo = { model?: string; manufacturer?: string; os?: string; osVersion?: string; freeMemoryMb?: number; totalMemoryMb?: number };

/** The device fields of a report, trimmed; undefined when none were sent. */
export function parseDevice(v: unknown): DeviceInfo | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const d = v as Record<string, unknown>;
  const out: DeviceInfo = {
    model: str(d.model, 120),
    manufacturer: str(d.manufacturer, 80),
    os: str(d.os, 40)?.toLowerCase(),
    osVersion: str(d.osVersion, 40),
    freeMemoryMb: num(d.freeMemoryMb),
    totalMemoryMb: num(d.totalMemoryMb),
  };
  const kept = Object.fromEntries(Object.entries(out).filter(([, x]) => x !== undefined)) as DeviceInfo;
  return Object.keys(kept).length ? kept : undefined;
}

/**
 * When a report happened. Reports sent on the next launch carry their own time; one older than 14 days or more
 * than 5 minutes ahead is taken as now.
 */
export function eventTime(v: unknown, now = new Date()): Date {
  if (v == null || v === '') return now;
  const t = new Date(typeof v === 'number' ? v : String(v));
  const ms = t.getTime();
  if (!Number.isFinite(ms) || ms < now.getTime() - 14 * DAY || ms > now.getTime() + 5 * 60 * 1000) return now;
  return t;
}

type App = { _id: unknown; taskflowOrganizationId: unknown; projectId: unknown; environmentId: unknown };

function sessionFields(body: Record<string, unknown>) {
  const device = parseDevice(body.device);
  const userId = str(body.userId, 200);
  const installId = str(body.installId, 200);
  return {
    userId,
    userKey: userId ? `u:${userId}` : installId ? `i:${installId}` : undefined,
    release: str(body.release, 100),
    build: str(body.build, 60),
    os: device?.os,
    osVersion: device?.osVersion,
    deviceModel: device?.model,
  };
}

/** Records a session start; a repeat of the same session changes nothing. */
export async function recordSession(app: App, body: Record<string, unknown>, now = new Date()) {
  const sessionId = str(body.sessionId, 100);
  if (!sessionId) throw new ApiError(400, 'sessionId is required');
  const fields = Object.fromEntries(Object.entries(sessionFields(body)).filter(([, v]) => v !== undefined));
  await MonitorAppSession.updateOne(
    { appId: app._id, sessionId },
    {
      $setOnInsert: {
        taskflowOrganizationId: app.taskflowOrganizationId,
        projectId: app.projectId,
        environmentId: app.environmentId,
        appId: app._id,
        sessionId,
        startedAt: eventTime(body.startedAt, now),
        ...fields,
      },
    },
    { upsert: true }
  );
  return { ok: true };
}

/** Marks the session a fatal report ended as crashed, adding it if its start never arrived. */
export async function markSessionCrashed(app: App, body: Record<string, unknown>, kind: ErrorKind, at: Date) {
  const sessionId = str(body.sessionId, 100);
  if (!sessionId) return;
  const fields = Object.fromEntries(Object.entries(sessionFields(body)).filter(([, v]) => v !== undefined));
  await MonitorAppSession.updateOne(
    { appId: app._id, sessionId },
    {
      $set: { crashed: true, crashKind: kind, crashedAt: at },
      $setOnInsert: {
        taskflowOrganizationId: app.taskflowOrganizationId,
        projectId: app.projectId,
        environmentId: app.environmentId,
        appId: app._id,
        sessionId,
        startedAt: at,
        ...fields,
      },
    },
    { upsert: true }
  );
}

/** Crash-free share in percent; null with nothing counted. */
export const crashFree = (crashed: number, total: number) => (total > 0 ? round((1 - crashed / total) * 100) : null);

/** "android 14" from the device's OS and version. */
const osLabel = {
  $cond: [
    { $ifNull: ['$device.os', false] },
    { $trim: { input: { $concat: [{ $ifNull: ['$device.os', ''] }, ' ', { $ifNull: ['$device.osVersion', ''] }] } } },
    null,
  ],
};

const RANGES: Record<string, number> = { '7d': 7, '30d': 30, '90d': 90 };

type ReleaseRow = { _id: string | null; sessions: number; crashed: number; users: number; crashedUsers: number; lastSeen: Date };

export async function mobileHealth(workspaceId: string | null | undefined, projectId: string, q: { range?: string; appId?: string; release?: string } = {}, now = new Date()) {
  const orgId = requireWorkspaceId(workspaceId);
  await assertProjectInWorkspace(projectId, orgId);
  const days = RANGES[q.range ?? ''] ?? 30;
  const since = new Date(now.getTime() - days * DAY);
  const scope: Record<string, unknown> = { taskflowOrganizationId: toOrgOid(orgId), projectId: new mongoose.Types.ObjectId(projectId) };
  if (q.appId) {
    if (!mongoose.Types.ObjectId.isValid(q.appId)) throw new ApiError(400, 'appId is not a valid id');
    scope.appId = new mongoose.Types.ObjectId(q.appId);
  }

  const releaseRows = await MonitorAppSession.aggregate<ReleaseRow>([
    { $match: { ...scope, startedAt: { $gte: since } } },
    // One row per release and user first, so a user with many sessions counts once.
    {
      $group: {
        _id: { release: '$release', user: { $ifNull: ['$userKey', '$sessionId'] } },
        sessions: { $sum: 1 },
        crashed: { $sum: { $cond: ['$crashed', 1, 0] } },
        lastSeen: { $max: '$startedAt' },
      },
    },
    {
      $group: {
        _id: '$_id.release',
        sessions: { $sum: '$sessions' },
        crashed: { $sum: '$crashed' },
        users: { $sum: 1 },
        crashedUsers: { $sum: { $cond: [{ $gt: ['$crashed', 0] }, 1, 0] } },
        lastSeen: { $max: '$lastSeen' },
      },
    },
    { $sort: { lastSeen: -1 } },
    { $limit: 30 },
  ]);
  const overall = await MonitorAppSession.aggregate<{ sessions: number; crashed: number; users: number; crashedUsers: number }>([
    { $match: { ...scope, startedAt: { $gte: since } } },
    { $group: { _id: { $ifNull: ['$userKey', '$sessionId'] }, sessions: { $sum: 1 }, crashed: { $sum: { $cond: ['$crashed', 1, 0] } } } },
    { $group: { _id: null, sessions: { $sum: '$sessions' }, crashed: { $sum: '$crashed' }, users: { $sum: 1 }, crashedUsers: { $sum: { $cond: [{ $gt: ['$crashed', 0] }, 1, 0] } } } },
  ]);
  const o = overall[0] ?? { sessions: 0, crashed: 0, users: 0, crashedUsers: 0 };

  const crashMatch: Record<string, unknown> = { ...scope, timestamp: { $gte: since }, $or: [{ kind: { $in: ['crash', 'anr'] } }, { fatal: true }] };
  if (q.release) crashMatch.release = q.release;
  const top = await MonitorErrorEvent.aggregate<{
    _id: string;
    count: number;
    message: string;
    type: string;
    kind: string;
    lastSeen: Date;
    users: string[];
    releases: string[];
  }>([
    { $match: crashMatch },
    {
      $group: {
        _id: '$fingerprint',
        count: { $sum: 1 },
        message: { $first: '$message' },
        type: { $first: '$type' },
        kind: { $first: '$kind' },
        lastSeen: { $max: '$timestamp' },
        users: { $addToSet: { $ifNull: ['$userId', '$sessionId'] } },
        releases: { $addToSet: '$release' },
      },
    },
    { $sort: { count: -1 } },
    { $limit: 20 },
  ]);
  const fps = top.map((t) => t._id);
  const split = async (key: Record<string, unknown>) =>
    fps.length
      ? MonitorErrorEvent.aggregate<{ _id: { fp: string; label: string | null }; count: number }>([
          { $match: { ...crashMatch, fingerprint: { $in: fps } } },
          { $group: { _id: { fp: '$fingerprint', label: key }, count: { $sum: 1 } } },
          { $sort: { count: -1 } },
        ])
      : [];
  const [byDeviceFp, byOsFp] = await Promise.all([split({ $ifNull: ['$device.model', null] }), split(osLabel)]);
  const groups = fps.length
    ? await MonitorErrorGroup.find({ ...scope, fingerprint: { $in: fps } }).select('_id fingerprint status linkedIssueKey').lean()
    : [];
  const groupOf = new Map(groups.map((g) => [g.fingerprint, g]));
  const topOf = (rows: Array<{ _id: { fp: string; label: string | null }; count: number }>, fp: string) =>
    rows
      .filter((r) => r._id.fp === fp)
      .slice(0, 3)
      .map((r) => ({ label: r._id.label ?? 'unknown', count: r.count }));

  const breakdown = async (key: Record<string, unknown>) =>
    (
      await MonitorErrorEvent.aggregate<{ _id: string | null; count: number }>([
        { $match: crashMatch },
        { $group: { _id: key, count: { $sum: 1 } } },
        { $sort: { count: -1 } },
        { $limit: 10 },
      ])
    ).map((r) => ({ label: r._id ?? 'unknown', count: r.count }));

  return {
    range: `${days}d`,
    sessions: o.sessions,
    crashedSessions: o.crashed,
    users: o.users,
    crashedUsers: o.crashedUsers,
    crashFreeSessions: crashFree(o.crashed, o.sessions),
    crashFreeUsers: crashFree(o.crashedUsers, o.users),
    releases: releaseRows.map((r) => ({
      release: r._id ?? 'unknown',
      sessions: r.sessions,
      crashedSessions: r.crashed,
      users: r.users,
      crashedUsers: r.crashedUsers,
      crashFreeSessions: crashFree(r.crashed, r.sessions),
      crashFreeUsers: crashFree(r.crashedUsers, r.users),
      lastSeen: r.lastSeen,
    })),
    topCrashes: top.map((t) => {
      const g = groupOf.get(t._id);
      return {
        fingerprint: t._id,
        groupId: g ? String(g._id) : null,
        status: g?.status ?? null,
        issueKey: g?.linkedIssueKey ?? null,
        message: t.message,
        type: t.type,
        kind: t.kind,
        count: t.count,
        users: t.users.filter(Boolean).length,
        releases: t.releases.filter(Boolean).slice(0, 5),
        lastSeen: t.lastSeen,
        devices: topOf(byDeviceFp, t._id),
        osVersions: topOf(byOsFp, t._id),
      };
    }),
    byDevice: await breakdown({ $ifNull: ['$device.model', null] }),
    byOs: await breakdown(osLabel),
  };
}
