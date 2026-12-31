/**
 * AUT-242: when each reminder is sent, per workspace. Every reminder is listed here once with its defaults (today's
 * timings); a workspace stores only what it changed, so a better default later still reaches workspaces that never
 * touched it. The jobs, and the CRM dashboard's "stale deal", read the same values.
 */
import mongoose, { Schema } from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { logAudit } from '../auditLogs/logAudit';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import type { ModuleId } from '../../shared/constants/moduleAccess';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';

const T = TASK_FLOW_PERMISSIONS.TASKFLOW;

export interface ReminderParam {
  key: string;
  label: string;
  unit: 'minutes' | 'hours' | 'days';
  default: number;
  min: number;
  max: number;
}

export interface ReminderDef {
  key: string;
  module: ModuleId;
  label: string;
  description: string;
  params: ReminderParam[];
  /** A list of days before a date, such as 90, 30 and 7 for renewals. */
  days?: { label: string; default: number[]; min: number; max: number };
  /** Who may change it, besides Core → Company admins. */
  manage: string[];
}

/** Today's SLA warning came from the server environment; it stays the default so nothing changes on upgrade. */
const envSlaWarn = (() => {
  const n = Number(process.env.SLA_WARN_MINUTES);
  return Number.isInteger(n) && n >= 5 && n <= 1440 ? n : 60;
})();

export const REMINDERS: readonly ReminderDef[] = [
  {
    key: 'issue_due',
    module: 'pm',
    label: 'Issue due dates',
    description: 'Tells the assignee an issue is due soon, and again while it is overdue.',
    params: [
      { key: 'dueSoonDays', label: 'Days before the due date', unit: 'days', default: 1, min: 0, max: 30 },
      { key: 'overdueDays', label: 'Keep reminding about overdue issues for', unit: 'days', default: 30, min: 0, max: 365 },
    ],
    manage: [T.PLATFORM.SETTINGS.MANAGE],
  },
  {
    key: 'milestone_due',
    module: 'pm',
    label: 'Milestones due soon',
    description: 'Tells the project lead a milestone is coming up.',
    params: [{ key: 'dueSoonDays', label: 'Days before the due date', unit: 'days', default: 3, min: 0, max: 60 }],
    manage: [T.PLATFORM.SETTINGS.MANAGE],
  },
  {
    key: 'milestone_missed',
    module: 'pm',
    label: 'Missed milestones',
    description: 'Tells connected webhooks about a milestone whose date passed while it was open.',
    params: [{ key: 'lookbackDays', label: 'Look back', unit: 'days', default: 7, min: 1, max: 90 }],
    manage: [T.PLATFORM.SETTINGS.MANAGE],
  },
  {
    key: 'sla_warning',
    module: 'service',
    label: 'SLA warnings',
    description: 'Warns the assignee before a ticket misses its first response or resolution target. Breaches are always sent.',
    params: [{ key: 'warnMinutes', label: 'Minutes before the target', unit: 'minutes', default: envSlaWarn, min: 5, max: 1440 }],
    manage: [T.SERVICE.SETTINGS.MANAGE, T.SERVICE.SLA.MANAGE],
  },
  {
    key: 'crm_follow_up',
    module: 'crm',
    label: 'CRM follow-ups',
    description: 'Reminds the owner of a lead follow-up or an open activity.',
    params: [
      { key: 'beforeMinutes', label: 'Minutes before it is due', unit: 'minutes', default: 60, min: 0, max: 1440 },
      { key: 'lateDays', label: 'Keep reminding about late ones for', unit: 'days', default: 7, min: 0, max: 60 },
    ],
    manage: [T.CRM.SETTINGS.MANAGE],
  },
  {
    key: 'crm_stale_deal',
    module: 'crm',
    label: 'Stale deals',
    description: 'Tells the owner an open deal has had no change for a while. The CRM dashboard counts stale deals the same way.',
    params: [{ key: 'staleDays', label: 'Days without a change', unit: 'days', default: 14, min: 1, max: 365 }],
    manage: [T.CRM.SETTINGS.MANAGE],
  },
  {
    key: 'licence_renewal',
    module: 'assets',
    label: 'Licence renewals',
    description: 'Tells the workspace admins a software licence renews soon.',
    params: [],
    days: { label: 'Days before renewal', default: [30, 7, 1], min: 1, max: 365 },
    manage: [T.ASSETS.LICENSE.MANAGE],
  },
  {
    key: 'vendor_document_expiry',
    module: 'procurement',
    label: 'Vendor documents expiring',
    description: 'Tells vendor managers before a vendor document with an expiry date, such as insurance or an NDA, runs out, and on the day it does.',
    params: [],
    days: { label: 'Days before it expires', default: [30, 7, 0], min: 0, max: 365 },
    manage: [T.PROCUREMENT.SETTINGS.MANAGE],
  },
];

const BY_KEY = new Map(REMINDERS.map((r) => [r.key, r]));

type Stored = Record<string, { enabled?: boolean; params?: Record<string, number>; days?: number[] }>;

const settingsSchema = new Schema(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true },
    /** Only what the workspace changed, by reminder key. */
    reminders: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: true, minimize: false }
);
export const ReminderSettings = mongoose.model('ReminderSettings', settingsSchema);

/** One workspace's reminder timings, defaults filled in. */
export type ReminderTuning = {
  enabled: (key: string) => boolean;
  param: (key: string, param: string) => number;
  days: (key: string) => number[];
};

export function tuningFrom(stored: Stored | null | undefined): ReminderTuning {
  const s = stored ?? {};
  return {
    enabled: (key) => s[key]?.enabled !== false,
    param: (key, param) => {
      const def = BY_KEY.get(key)?.params.find((p) => p.key === param);
      if (!def) throw new Error(`Unknown reminder setting ${key}.${param}`);
      return s[key]?.params?.[param] ?? def.default;
    },
    days: (key) => [...(s[key]?.days ?? BY_KEY.get(key)?.days?.default ?? [])].sort((a, b) => b - a),
  };
}

const DEFAULTS = tuningFrom(null);

/** Timings for many workspaces at once, for the jobs. A workspace with no settings gets the defaults. */
export async function reminderTunings(orgIds: Array<string | mongoose.Types.ObjectId | null | undefined>): Promise<(orgId: unknown) => ReminderTuning> {
  const ids = [...new Set(orgIds.filter(Boolean).map(String))].filter((id) => mongoose.Types.ObjectId.isValid(id));
  const rows = ids.length ? await ReminderSettings.find({ taskflowOrganizationId: { $in: ids } }).select('taskflowOrganizationId reminders').lean() : [];
  const map = new Map((rows as Array<{ taskflowOrganizationId: unknown; reminders?: Stored }>).map((r) => [String(r.taskflowOrganizationId), tuningFrom(r.reminders)]));
  return (orgId) => (orgId ? map.get(String(orgId)) : undefined) ?? DEFAULTS;
}

/**
 * Timings for every workspace that changed any, for a job that looks across all workspaces: `of(orgId)` gives one
 * workspace's, and `widest(key, param)` the largest value in use, so one query can cover all of them.
 */
export async function allReminderTunings() {
  const rows = (await ReminderSettings.find({}).select('taskflowOrganizationId reminders').lean()) as Array<{ taskflowOrganizationId: unknown; reminders?: Stored }>;
  const map = new Map(rows.map((r) => [String(r.taskflowOrganizationId), tuningFrom(r.reminders)]));
  const all = [DEFAULTS, ...map.values()];
  return {
    of: (orgId: unknown): ReminderTuning => (orgId ? map.get(String(orgId)) : undefined) ?? DEFAULTS,
    widest: (key: string, param: string) => Math.max(...all.map((t) => t.param(key, param))),
    shortest: (key: string, param: string) => Math.min(...all.map((t) => t.param(key, param))),
    widestDays: (key: string) => Math.max(...all.map((t) => t.days(key)[0] ?? 0)),
  };
}

export async function reminderTuning(orgId: string | mongoose.Types.ObjectId): Promise<ReminderTuning> {
  return (await reminderTunings([orgId]))(orgId);
}

/** Days before a date for each reminder bucket: the smallest one the date falls into, or null. */
export function dayBucket(date: Date, now: Date, days: number[]): number | null {
  const daysLeft = (date.getTime() - now.getTime()) / 86_400_000;
  if (daysLeft < 0) return null;
  const buckets = days.filter((b) => daysLeft <= b);
  return buckets.length ? Math.min(...buckets) : null;
}

// ── The settings page ─────────────────────────────────────────────────────

async function storedOf(orgId: string): Promise<Stored> {
  const row = (await ReminderSettings.findOne({ taskflowOrganizationId: orgId }).lean()) as { reminders?: Stored } | null;
  return row?.reminders ?? {};
}

const canChange = (permissions: string[], def: ReminderDef) =>
  [T.CORE.COMPANY.UPDATE, ...def.manage].some((p) => userHasPermission(permissions, p));

export async function getReminderSettings(orgId: string, permissions: string[], enabledModules: Partial<Record<ModuleId, boolean>>) {
  const stored = await storedOf(orgId);
  const t = tuningFrom(stored);
  return REMINDERS.filter((r) => enabledModules[r.module] !== false).map((r) => ({
    key: r.key,
    module: r.module,
    label: r.label,
    description: r.description,
    enabled: t.enabled(r.key),
    canChange: canChange(permissions, r),
    params: r.params.map((p) => ({ ...p, value: t.param(r.key, p.key) })),
    ...(r.days ? { days: { ...r.days, value: t.days(r.key) } } : {}),
  }));
}

function whole(value: unknown, min: number, max: number, what: string): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  if (!Number.isInteger(n) || n < min || n > max) throw new ApiError(400, `${what} must be a whole number from ${min} to ${max}`);
  return n;
}

export async function saveReminderSettings(
  orgId: string,
  userId: string,
  permissions: string[],
  input: unknown,
  enabledModules: Partial<Record<ModuleId, boolean>>
) {
  const list = Array.isArray((input as { reminders?: unknown })?.reminders) ? ((input as { reminders: unknown[] }).reminders) : null;
  if (!list) throw new ApiError(400, 'Send the reminders to change as a list');
  const stored = structuredClone(await storedOf(orgId));
  const changed: string[] = [];
  for (const raw of list as Array<{ key?: string; enabled?: unknown; params?: Record<string, unknown>; days?: unknown } | null>) {
    const def = raw?.key ? BY_KEY.get(raw.key) : undefined;
    if (!raw || !def) throw new ApiError(400, 'Unknown reminder');
    if (!canChange(permissions, def)) throw new ApiError(403, `You can't change "${def.label}"`);
    if (enabledModules[def.module] === false) throw new ApiError(400, `"${def.label}" belongs to a module that is turned off`);
    const mine = { ...stored[def.key] };
    if (raw.enabled !== undefined) {
      if (raw.enabled === true) delete mine.enabled;
      else mine.enabled = false;
    }
    const params = { ...mine.params };
    for (const p of def.params) {
      if (raw.params?.[p.key] === undefined) continue;
      const value = whole(raw.params[p.key], p.min, p.max, `"${p.label}" of "${def.label}"`);
      // Defaults are not stored, so a better default later still reaches this workspace.
      if (value === p.default) delete params[p.key];
      else params[p.key] = value;
    }
    if (Object.keys(params).length) mine.params = params;
    else delete mine.params;
    if (def.days && raw.days !== undefined) {
      if (!Array.isArray(raw.days) || raw.days.length > 10) throw new ApiError(400, `"${def.days.label}" must be a list of up to 10 numbers`);
      const days = [...new Set(raw.days.map((d) => whole(d, def.days!.min, def.days!.max, `"${def.days!.label}"`)))].sort((a, b) => b - a);
      if (!days.length) throw new ApiError(400, `"${def.days.label}" needs at least one day; turn the reminder off instead`);
      if (days.join() === [...def.days.default].sort((a, b) => b - a).join()) delete mine.days;
      else mine.days = days;
    }
    if (Object.keys(mine).length) stored[def.key] = mine;
    else delete stored[def.key];
    changed.push(def.key);
  }
  const before = await storedOf(orgId);
  await ReminderSettings.findOneAndUpdate({ taskflowOrganizationId: orgId }, { $set: { reminders: stored } }, { upsert: true });
  logAudit({ userId, action: 'core.reminders.update', resourceType: 'reminder_settings', resourceId: orgId, meta: { workspaceId: orgId, changed, before, after: stored } });
  return getReminderSettings(orgId, permissions, enabledModules);
}
