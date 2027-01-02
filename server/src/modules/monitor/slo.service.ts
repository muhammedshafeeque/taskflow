/**
 * SLOs and long-term uptime (AUT-431).
 *
 * An SLO is a share of good events against a target:
 * - uptime: uptime checks that passed (99.9% by default);
 * - latency: incoming requests at or under a time ("p95 under 2 s" is 95% of requests at or under 2000 ms);
 * - error_rate: incoming requests without a 5xx ("errors under 1%" is 99% good).
 *
 * Raw samples expire after 14 days, so the scheduler rolls them up into daily rows that are kept for good: one row
 * per uptime check and day (up, total, minutes down) and one per latency or error SLO and day. The first rollup
 * fills the last 12 full days from the samples still there. Outages (from the first failed check to the next
 * passing one) are kept too. The dashboard shows each SLO's value this month, its target and the error budget
 * left; the monthly client report adds up every check of the projects linked to a CRM account, as JSON, a PDF or
 * an email, and breached SLOs can count toward a contract's SLA credit.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { CoreCompanySettings } from '../core/models/coreCompanySettings.model';
import { isValidTimeZone, zonedToUtc } from '../issues/recurring/recurrenceSchedule';
import { assertProjectInWorkspace } from './setup.service';
import {
  MonitorHttpCall,
  MonitorOutage,
  MonitorProject,
  MonitorSlo,
  MonitorSloDaily,
  MonitorTransaction,
  MonitorUptimeCheck,
  MonitorUptimeDaily,
  MonitorUptimeSample,
} from './monitor.models';
import { Project } from '../projects/project.model';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { buildPdf, textPages } from '../../utils/simplePdf';
import { sendCustomerEmail } from '../../services/email.service';
import { brandOf } from '../core/brand';

const DAY = 24 * 60 * 60 * 1000;
const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v));
const validId = (v: unknown) => typeof v === 'string' && mongoose.Types.ObjectId.isValid(v);
const round = (n: number, d = 3) => Math.round(n * 10 ** d) / 10 ** d;

export const SLO_KINDS = ['uptime', 'latency', 'error_rate'] as const;
export type SloKind = (typeof SLO_KINDS)[number];

/** Defaults when a field is left out. */
export const SLO_DEFAULTS: Record<SloKind, { target: number; thresholdMs?: number }> = {
  uptime: { target: 99.9 },
  latency: { target: 95, thresholdMs: 2000 },
  error_rate: { target: 99 },
};

/** Days rolled up from raw samples, counting today: 12 full days plus today, inside the 14-day sample life. */
export const ROLLUP_DAYS = 13;

// ── Dates ───────────────────────────────────────────────────────────────

/** The calendar day of an instant in a time zone, as YYYY-MM-DD. */
export function dayKey(d: Date | number, tz: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(d));
}

/** The instant a YYYY-MM-DD day starts in a time zone. */
export function dayStart(day: string, tz: string): Date {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(zonedToUtc(y, m - 1, d, 0, 0, tz));
}

export function parseMonth(month: string): { y: number; m: number } {
  const x = /^(\d{4})-(\d{2})$/.exec(month || '');
  const m = x ? Number(x[2]) : 0;
  if (!x || m < 1 || m > 12) throw new ApiError(400, 'Give the month as YYYY-MM');
  return { y: Number(x[1]), m };
}

export function monthDays(month: string): string[] {
  const { y, m } = parseMonth(month);
  const n = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return Array.from({ length: n }, (_, i) => `${month}-${String(i + 1).padStart(2, '0')}`);
}

export function nextMonth(month: string): string {
  const { y, m } = parseMonth(month);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
}

/** The start and end instants of a month in a time zone. */
export function monthBounds(month: string, tz: string): { from: Date; to: Date } {
  return { from: dayStart(`${month}-01`, tz), to: dayStart(`${nextMonth(month)}-01`, tz) };
}

export async function companyTz(orgId: unknown): Promise<string> {
  const s = await CoreCompanySettings.findOne({ taskflowOrganizationId: orgId }).select('timezone').lean();
  const tz = (s as { timezone?: string } | null)?.timezone;
  return tz && isValidTimeZone(tz) ? tz : 'UTC';
}

// ── Sums, targets and budgets ───────────────────────────────────────────

/**
 * Where an SLO stands: its value, whether it meets the target, and the share of the error budget left. The budget is
 * the bad events the target allows; below 0 it's overspent.
 */
export function sloFigures(good: number, total: number, target: number) {
  const bad = Math.max(0, total - good);
  const value = total > 0 ? round((good / total) * 100) : null;
  const allowedBad = total * (1 - target / 100);
  let budgetLeftPercent: number;
  if (total === 0) budgetLeftPercent = 100;
  else if (allowedBad <= 0) budgetLeftPercent = bad > 0 ? -100 : 100;
  else budgetLeftPercent = Math.max(-1000, round((1 - bad / allowedBad) * 100, 1)) || 0; // never -0
  return { good, total, bad, value, target, met: value == null ? null : value >= target, budgetLeftPercent, allowedBad: round(allowedBad, 2) };
}

/** The minutes of downtime a target allows in a month. */
export function allowedDowntimeMinutes(target: number, days: number): number {
  return round(days * 24 * 60 * (1 - target / 100), 1);
}

export function describeSlo(s: { kind: string; target: number; thresholdMs?: number | null }): string {
  if (s.kind === 'uptime') return `${s.target}% uptime`;
  if (s.kind === 'latency') {
    const ms = s.thresholdMs ?? SLO_DEFAULTS.latency.thresholdMs!;
    const time = ms >= 1000 && ms % 100 === 0 ? `${ms / 1000} s` : `${ms} ms`;
    return Number(s.target) === 95 ? `p95 response under ${time}` : `${s.target}% of requests under ${time}`;
  }
  return `error rate under ${round(100 - s.target, 3)}%`;
}

type SloInput = { name?: string; kind: SloKind; target: number; thresholdMs?: number; checkId?: mongoose.Types.ObjectId | null; appId?: mongoose.Types.ObjectId | null; enabled?: boolean };

/** Checks an SLO from the UI or MCP and fills the defaults. */
export function normalizeSlo(input: Record<string, unknown>, prior?: { kind: SloKind; target: number; thresholdMs?: number | null }): SloInput {
  const kind = String(input.kind ?? prior?.kind ?? '') as SloKind;
  if (!SLO_KINDS.includes(kind)) throw new ApiError(400, 'kind is uptime, latency or error_rate');
  const d = SLO_DEFAULTS[kind];
  const out: SloInput = { kind, target: prior && prior.kind === kind ? prior.target : d.target };
  if (input.target !== undefined) {
    const t = Number(input.target);
    if (!Number.isFinite(t) || t < 1 || t > 100) throw new ApiError(400, 'The target is a percent between 1 and 100');
    out.target = round(t, 4);
  } else if (input.maxErrorPercent !== undefined && kind === 'error_rate') {
    const e = Number(input.maxErrorPercent);
    if (!Number.isFinite(e) || e < 0 || e >= 99) throw new ApiError(400, 'The error rate limit is a percent from 0 to 99');
    out.target = round(100 - e, 4);
  }
  if (kind === 'latency') {
    const raw = input.thresholdMs ?? (prior?.kind === 'latency' ? prior.thresholdMs : undefined) ?? d.thresholdMs;
    const ms = Number(raw);
    if (!Number.isFinite(ms) || ms < 1 || ms > 600000) throw new ApiError(400, 'thresholdMs is between 1 and 600000');
    out.thresholdMs = Math.round(ms);
  }
  for (const key of ['checkId', 'appId'] as const) {
    const v = input[key];
    if (v === null || v === '') out[key] = null;
    else if (v !== undefined) {
      if (!validId(v)) throw new ApiError(400, `${key} is not a valid id`);
      out[key] = oid(v);
    }
  }
  if (kind !== 'uptime' && out.checkId) throw new ApiError(400, 'Only an uptime SLO is tied to an uptime check');
  if (kind === 'uptime' && out.appId) throw new ApiError(400, 'An uptime SLO is tied to a check, not an app');
  if (input.name !== undefined) {
    const name = String(input.name).trim().slice(0, 120);
    if (name) out.name = name;
  }
  if (input.enabled !== undefined) out.enabled = Boolean(input.enabled);
  return out;
}

// ── Outages ─────────────────────────────────────────────────────────────

/** Opens an outage on the first failed check, and closes it on the next passing one. */
export async function recordUptimeResult(
  check: { _id: unknown; taskflowOrganizationId: unknown; projectId: unknown },
  ok: boolean,
  error: string | undefined,
  at = new Date()
) {
  const checkId = oid(check._id);
  if (ok) {
    await MonitorOutage.updateMany({ checkId, endedAt: null }, { $set: { endedAt: at } });
    return;
  }
  const open = await MonitorOutage.findOneAndUpdate(
    { checkId, endedAt: null },
    { $inc: { failedChecks: 1 }, ...(error ? { $set: { lastError: error.slice(0, 300) } } : {}) },
    { new: true }
  );
  if (!open) {
    await MonitorOutage.create({
      taskflowOrganizationId: check.taskflowOrganizationId,
      projectId: check.projectId,
      checkId,
      startedAt: at,
      lastError: error?.slice(0, 300),
    });
  }
}

/** Minutes of an outage that fall between two instants (an open one runs to `now`). */
export function outageMinutesIn(o: { startedAt: Date; endedAt?: Date | null }, from: Date, to: Date, now = new Date()): number {
  const s = Math.max(new Date(o.startedAt).getTime(), from.getTime());
  const e = Math.min(o.endedAt ? new Date(o.endedAt).getTime() : now.getTime(), to.getTime());
  return e > s ? round((e - s) / 60000, 1) : 0;
}

// ── Daily rollup ────────────────────────────────────────────────────────

let lastRollup = 0;

/** The days a rollup may write: today and the 12 before it, oldest first. */
export function rollupWindow(now: Date, tz: string): string[] {
  const keys = new Set<string>();
  for (let i = ROLLUP_DAYS - 1; i >= 0; i--) keys.add(dayKey(now.getTime() - i * DAY, tz));
  return [...keys];
}

/** A day is final once it ended at least two hours ago; a final row is never written again. */
export const isFinalDay = (day: string, now: Date, tz: string) => day <= dayKey(now.getTime() - 26 * 60 * 60 * 1000, tz);

async function rollupUptime(orgId: mongoose.Types.ObjectId, tz: string, now: Date) {
  const checks = await MonitorUptimeCheck.find({ taskflowOrganizationId: orgId }).select('_id projectId intervalMinutes').lean();
  if (!checks.length) return;
  const window = rollupWindow(now, tz);
  const since = dayStart(window[0], tz);
  const finals = new Set(
    (await MonitorUptimeDaily.find({ taskflowOrganizationId: orgId, day: { $in: window }, final: true }).select('checkId day').lean()).map(
      (r) => `${String(r.checkId)}:${r.day}`
    )
  );
  const rows = await MonitorUptimeSample.aggregate<{ _id: { checkId: mongoose.Types.ObjectId; day: string }; total: number; up: number; latency: number | null }>([
    // Samples taken during a maintenance window don't count (AUT-433).
    { $match: { taskflowOrganizationId: orgId, timestamp: { $gte: since }, maintenance: { $ne: true } } },
    {
      $group: {
        _id: { checkId: '$checkId', day: { $dateToString: { format: '%Y-%m-%d', date: '$timestamp', timezone: tz } } },
        total: { $sum: 1 },
        up: { $sum: { $cond: ['$ok', 1, 0] } },
        latency: { $avg: '$latencyMs' },
      },
    },
  ]);
  const byId = new Map(checks.map((c) => [String(c._id), c]));
  const ops: mongoose.AnyBulkWriteOperation[] = [];
  for (const r of rows) {
    const c = byId.get(String(r._id.checkId));
    if (!c || !window.includes(r._id.day) || finals.has(`${String(c._id)}:${r._id.day}`)) continue;
    const interval = Math.max(1, Number(c.intervalMinutes) || 5);
    ops.push({
      updateOne: {
        filter: { checkId: c._id, day: r._id.day },
        update: {
          $set: {
            taskflowOrganizationId: orgId,
            projectId: c.projectId,
            up: r.up,
            total: r.total,
            downMinutes: Math.min(24 * 60, (r.total - r.up) * interval),
            avgLatencyMs: r.latency == null ? undefined : Math.round(r.latency),
            final: isFinalDay(r._id.day, now, tz),
          },
        },
        upsert: true,
      },
    });
  }
  if (ops.length) await MonitorUptimeDaily.bulkWrite(ops as never, { ordered: false });
}

type DayCount = { _id: string; total: number; good: number };

async function requestCounts(slo: { kind: string; projectId: unknown; appId?: unknown; thresholdMs?: number | null }, since: Date, tz: string): Promise<DayCount[]> {
  const day = { $dateToString: { format: '%Y-%m-%d', date: '$timestamp', timezone: tz } };
  const scope: Record<string, unknown> = { projectId: oid(slo.projectId), timestamp: { $gte: since }, ...(slo.appId ? { appId: oid(slo.appId) } : {}) };
  const goodHttp = slo.kind === 'latency' ? { $lte: [{ $ifNull: ['$durationMs', 0] }, Number(slo.thresholdMs) || 0] } : { $lt: [{ $ifNull: ['$status', 0] }, 500] };
  const http = await MonitorHttpCall.aggregate<DayCount>([
    { $match: { ...scope, direction: 'in' } },
    { $group: { _id: day, total: { $sum: 1 }, good: { $sum: { $cond: [goodHttp, 1, 0] } } } },
  ]);
  if (http.some((r) => r.total > 0)) return http;
  // Apps that only send transactions (the Node SDK).
  const goodTx =
    slo.kind === 'latency'
      ? { $lte: ['$durationMs', Number(slo.thresholdMs) || 0] }
      : { $not: [{ $regexMatch: { input: { $ifNull: ['$status', ''] }, regex: /^(5\d\d|error)$/i } }] };
  return MonitorTransaction.aggregate<DayCount>([
    { $match: scope },
    { $group: { _id: day, total: { $sum: 1 }, good: { $sum: { $cond: [goodTx, 1, 0] } } } },
  ]);
}

async function rollupRequestSlos(orgId: mongoose.Types.ObjectId, tz: string, now: Date) {
  const slos = await MonitorSlo.find({ taskflowOrganizationId: orgId, kind: { $in: ['latency', 'error_rate'] } }).lean();
  if (!slos.length) return;
  const window = rollupWindow(now, tz);
  const finals = await MonitorSloDaily.find({ sloId: { $in: slos.map((s) => s._id) }, day: { $in: window }, final: true }).select('sloId day').lean();
  const done = new Set(finals.map((r) => `${String(r.sloId)}:${r.day}`));
  for (const s of slos) {
    const open = window.filter((d) => !done.has(`${String(s._id)}:${d}`));
    if (!open.length) continue;
    const counts = await requestCounts(s, dayStart(open[0], tz), tz);
    const ops = counts
      .filter((r) => open.includes(r._id))
      .map((r) => ({
        updateOne: {
          filter: { sloId: s._id, day: r._id },
          update: { $set: { taskflowOrganizationId: orgId, projectId: s.projectId, good: r.good, total: r.total, final: isFinalDay(r._id, now, tz) } },
          upsert: true,
        },
      }));
    if (ops.length) await MonitorSloDaily.bulkWrite(ops as never, { ordered: false });
  }
}

/** Rolls raw samples into the daily rows, at most every 15 minutes unless forced. */
export async function rollupDaily(now = new Date(), force = false): Promise<{ orgs: number } | null> {
  if (!force && now.getTime() - lastRollup < 15 * 60 * 1000) return null;
  lastRollup = now.getTime();
  const orgs = new Set<string>([
    ...(await MonitorUptimeCheck.distinct('taskflowOrganizationId')).map(String),
    ...(await MonitorSlo.distinct('taskflowOrganizationId')).map(String),
  ]);
  for (const id of orgs) {
    const orgId = oid(id);
    const tz = await companyTz(orgId);
    await rollupUptime(orgId, tz, now);
    await rollupRequestSlos(orgId, tz, now);
  }
  return { orgs: orgs.size };
}

// ── Status for a month ──────────────────────────────────────────────────

type SloDoc = {
  _id: mongoose.Types.ObjectId;
  projectId: mongoose.Types.ObjectId;
  name: string;
  kind: SloKind;
  target: number;
  thresholdMs?: number | null;
  checkId?: mongoose.Types.ObjectId | null;
  appId?: mongoose.Types.ObjectId | null;
  enabled?: boolean;
};

/** Good and total per day of a month for one SLO. */
async function sloDays(s: SloDoc, month: string): Promise<Array<{ day: string; good: number; total: number }>> {
  const days = monthDays(month);
  if (s.kind === 'uptime') {
    const filter: Record<string, unknown> = { projectId: s.projectId, day: { $in: days } };
    if (s.checkId) filter.checkId = s.checkId;
    const rows = await MonitorUptimeDaily.find(filter).select('day up total').lean();
    const by = new Map<string, { good: number; total: number }>();
    for (const r of rows) {
      const x = by.get(r.day) ?? { good: 0, total: 0 };
      x.good += r.up ?? 0;
      x.total += r.total ?? 0;
      by.set(r.day, x);
    }
    return [...by.entries()].map(([day, x]) => ({ day, ...x })).sort((a, b) => a.day.localeCompare(b.day));
  }
  const rows = await MonitorSloDaily.find({ sloId: s._id, day: { $in: days } }).select('day good total').sort({ day: 1 }).lean();
  return rows.map((r) => ({ day: r.day, good: r.good ?? 0, total: r.total ?? 0 }));
}

export async function sloMonthStatus(s: SloDoc, month: string, now = new Date(), tz = 'UTC') {
  const days = await sloDays(s, month);
  const good = days.reduce((n, d) => n + d.good, 0);
  const total = days.reduce((n, d) => n + d.total, 0);
  const f = sloFigures(good, total, s.target);
  const inMonth = monthDays(month).length;
  const out: Record<string, unknown> = {
    _id: String(s._id),
    projectId: String(s.projectId),
    name: s.name,
    kind: s.kind,
    thresholdMs: s.thresholdMs ?? null,
    checkId: s.checkId ? String(s.checkId) : null,
    appId: s.appId ? String(s.appId) : null,
    enabled: s.enabled !== false,
    objective: describeSlo(s),
    month,
    ...f,
    daily: days.map((d) => ({ day: d.day, value: d.total ? round((d.good / d.total) * 100) : null })),
  };
  if (s.kind === 'uptime') {
    const filter: Record<string, unknown> = { projectId: s.projectId, day: { $in: monthDays(month) } };
    if (s.checkId) filter.checkId = s.checkId;
    const down = (await MonitorUptimeDaily.find(filter).select('downMinutes').lean()).reduce((n, r) => n + (r.downMinutes ?? 0), 0);
    const checks = s.checkId ? 1 : Math.max(1, await MonitorUptimeCheck.countDocuments({ projectId: s.projectId }));
    const allowed = allowedDowntimeMinutes(s.target, inMonth) * checks;
    out.downMinutes = round(down, 1);
    out.allowedDowntimeMinutes = allowed;
    out.downtimeLeftMinutes = round(allowed - down, 1);
  }
  out.current = month === dayKey(now, tz).slice(0, 7);
  return out;
}

const currentMonth = (now: Date, tz: string) => dayKey(now, tz).slice(0, 7);

export async function listSlos(workspaceId: string | null | undefined, projectId: string, month?: string) {
  const orgId = requireWorkspaceId(workspaceId);
  await assertProjectInWorkspace(projectId, orgId);
  const tz = await companyTz(toOrgOid(orgId));
  if (month) parseMonth(month);
  const m = month || currentMonth(new Date(), tz);
  const slos = (await MonitorSlo.find({ taskflowOrganizationId: toOrgOid(orgId), projectId }).sort({ createdAt: 1 }).lean()) as unknown as SloDoc[];
  return {
    month: m,
    timeZone: tz,
    defaults: SLO_DEFAULTS,
    slos: await Promise.all(slos.map((s) => sloMonthStatus(s, m, new Date(), tz))),
  };
}

async function checkBelongs(orgId: string, projectId: string, input: SloInput) {
  if (input.checkId && !(await MonitorUptimeCheck.exists({ _id: input.checkId, projectId, taskflowOrganizationId: toOrgOid(orgId) })))
    throw new ApiError(400, 'That uptime check is not in this project');
}

export async function createSlo(workspaceId: string | null | undefined, projectId: string, input: Record<string, unknown>) {
  const orgId = requireWorkspaceId(workspaceId);
  await assertProjectInWorkspace(projectId, orgId);
  const body = normalizeSlo(input);
  await checkBelongs(orgId, projectId, body);
  if ((await MonitorSlo.countDocuments({ projectId })) >= 50) throw new ApiError(400, 'Up to 50 SLOs a project');
  const doc = await MonitorSlo.create({ taskflowOrganizationId: toOrgOid(orgId), projectId, ...body, name: body.name || describeSlo(body) });
  // Latency and error SLOs start from the requests still in the last 12 days.
  if (body.kind !== 'uptime') await rollupRequestSlos(toOrgOid(orgId), await companyTz(toOrgOid(orgId)), new Date()).catch(() => undefined);
  const tz = await companyTz(toOrgOid(orgId));
  return sloMonthStatus(doc.toObject() as unknown as SloDoc, currentMonth(new Date(), tz), new Date(), tz);
}

export async function updateSlo(workspaceId: string | null | undefined, projectId: string, sloId: string, input: Record<string, unknown>) {
  const orgId = requireWorkspaceId(workspaceId);
  await assertProjectInWorkspace(projectId, orgId);
  if (!validId(sloId)) throw new ApiError(404, 'SLO not found');
  const prior = (await MonitorSlo.findOne({ _id: sloId, projectId, taskflowOrganizationId: toOrgOid(orgId) }).lean()) as unknown as SloDoc | null;
  if (!prior) throw new ApiError(404, 'SLO not found');
  const body = normalizeSlo({ checkId: prior.checkId ? String(prior.checkId) : undefined, appId: prior.appId ? String(prior.appId) : undefined, ...input }, prior);
  await checkBelongs(orgId, projectId, body);
  const changedCount = body.kind !== prior.kind || body.thresholdMs !== (prior.thresholdMs ?? undefined) || String(body.appId ?? '') !== String(prior.appId ?? '');
  const doc = await MonitorSlo.findOneAndUpdate({ _id: sloId }, { $set: { ...body, ...(body.checkId === null ? { checkId: null } : {}) } }, { new: true }).lean();
  // What counts as good changed, so the stored days no longer fit; they're counted again from the samples still kept.
  if (changedCount) {
    await MonitorSloDaily.deleteMany({ sloId: prior._id });
    if (body.kind !== 'uptime') await rollupRequestSlos(toOrgOid(orgId), await companyTz(toOrgOid(orgId)), new Date()).catch(() => undefined);
  }
  const tz = await companyTz(toOrgOid(orgId));
  return sloMonthStatus(doc as unknown as SloDoc, currentMonth(new Date(), tz), new Date(), tz);
}

export async function deleteSlo(workspaceId: string | null | undefined, projectId: string, sloId: string) {
  const orgId = requireWorkspaceId(workspaceId);
  await assertProjectInWorkspace(projectId, orgId);
  if (!validId(sloId)) throw new ApiError(404, 'SLO not found');
  const r = await MonitorSlo.deleteOne({ _id: sloId, projectId, taskflowOrganizationId: toOrgOid(orgId) });
  if (!r.deletedCount) throw new ApiError(404, 'SLO not found');
  await MonitorSloDaily.deleteMany({ sloId: oid(sloId) });
  return { deleted: true };
}

/** Uptime per day for a check (or the whole project), for any range kept, e.g. a year. */
export async function uptimeHistory(workspaceId: string | null | undefined, projectId: string, q: { from?: string; to?: string; checkId?: string }) {
  const orgId = requireWorkspaceId(workspaceId);
  await assertProjectInWorkspace(projectId, orgId);
  const tz = await companyTz(toOrgOid(orgId));
  const today = dayKey(new Date(), tz);
  const isDay = (s?: string) => Boolean(s && /^\d{4}-\d{2}-\d{2}$/.test(s));
  const to = isDay(q.to) ? q.to! : today;
  const from = isDay(q.from) ? q.from! : dayKey(new Date().getTime() - 365 * DAY, tz);
  const filter: Record<string, unknown> = { taskflowOrganizationId: toOrgOid(orgId), projectId: oid(projectId), day: { $gte: from, $lte: to } };
  if (q.checkId) {
    if (!validId(q.checkId)) throw new ApiError(400, 'checkId is not a valid id');
    filter.checkId = oid(q.checkId);
  }
  const rows = await MonitorUptimeDaily.aggregate<{ _id: string; up: number; total: number; downMinutes: number }>([
    { $match: filter },
    { $group: { _id: '$day', up: { $sum: '$up' }, total: { $sum: '$total' }, downMinutes: { $sum: '$downMinutes' } } },
    { $sort: { _id: 1 } },
  ]);
  const months = new Map<string, { up: number; total: number; downMinutes: number }>();
  for (const r of rows) {
    const m = r._id.slice(0, 7);
    const x = months.get(m) ?? { up: 0, total: 0, downMinutes: 0 };
    x.up += r.up;
    x.total += r.total;
    x.downMinutes += r.downMinutes;
    months.set(m, x);
  }
  const pct = (up: number, total: number) => (total ? round((up / total) * 100) : null);
  const up = rows.reduce((n, r) => n + r.up, 0);
  const total = rows.reduce((n, r) => n + r.total, 0);
  return {
    from,
    to,
    timeZone: tz,
    uptimePercent: pct(up, total),
    downMinutes: round(rows.reduce((n, r) => n + r.downMinutes, 0), 1),
    days: rows.map((r) => ({ day: r._id, uptimePercent: pct(r.up, r.total), downMinutes: round(r.downMinutes, 1) })),
    months: [...months.entries()].map(([month, x]) => ({ month, uptimePercent: pct(x.up, x.total), downMinutes: round(x.downMinutes, 1) })),
  };
}

// ── Client reports ──────────────────────────────────────────────────────

/** Monitor projects whose Autrium project belongs to a CRM account. */
async function accountMonitorProjects(orgId: mongoose.Types.ObjectId, accountId: mongoose.Types.ObjectId) {
  const projects = await Project.find({ taskflowOrganizationId: orgId, crmAccountId: accountId }).select('_id name').lean();
  if (!projects.length) return [];
  return MonitorProject.find({ taskflowOrganizationId: orgId, sourceProjectId: { $in: projects.map((p) => p._id) } })
    .select('_id name key')
    .lean();
}

/** CRM accounts that have at least one monitored project, for the report picker. */
export async function uptimeReportClients(workspaceId: string | null | undefined) {
  const orgId = toOrgOid(requireWorkspaceId(workspaceId));
  const sources = (await MonitorProject.find({ taskflowOrganizationId: orgId, sourceProjectId: { $ne: null } }).select('sourceProjectId').lean()).map(
    (m) => m.sourceProjectId
  ) as mongoose.Types.ObjectId[];
  if (!sources.length) return [];
  const accountIds = (await Project.distinct('crmAccountId', { _id: { $in: sources }, crmAccountId: { $ne: null } })) as mongoose.Types.ObjectId[];
  const accounts = await CrmAccount.find({ _id: { $in: accountIds }, taskflowOrganizationId: orgId }).select('_id name').sort({ name: 1 }).lean();
  return accounts.map((a) => ({ _id: String(a._id), name: a.name }));
}

export type ClientUptimeReport = Awaited<ReturnType<typeof buildClientReport>>;

async function buildClientReport(orgId: mongoose.Types.ObjectId, accountId: mongoose.Types.ObjectId, month: string, now = new Date()) {
  const account = await CrmAccount.findOne({ _id: accountId, taskflowOrganizationId: orgId }).select('_id name').lean();
  if (!account) throw new ApiError(404, 'Client not found');
  const tz = await companyTz(orgId);
  const days = monthDays(month);
  const { from, to } = monthBounds(month, tz);
  const projects = await accountMonitorProjects(orgId, accountId);
  const checks = projects.length
    ? await MonitorUptimeCheck.find({ taskflowOrganizationId: orgId, projectId: { $in: projects.map((p) => p._id) } }).select('_id projectId name url').lean()
    : [];
  const daily = checks.length ? await MonitorUptimeDaily.find({ checkId: { $in: checks.map((c) => c._id) }, day: { $in: days } }).lean() : [];
  const outages = checks.length
    ? await MonitorOutage.find({
        checkId: { $in: checks.map((c) => c._id) },
        startedAt: { $lt: to },
        $or: [{ endedAt: null }, { endedAt: { $gte: from } }],
      })
        .sort({ startedAt: 1 })
        .limit(500)
        .lean()
    : [];
  const projectName = new Map(projects.map((p) => [String(p._id), p.name]));
  const checkRows = checks.map((c) => {
    const rows = daily.filter((d) => String(d.checkId) === String(c._id));
    const up = rows.reduce((n, r) => n + (r.up ?? 0), 0);
    const total = rows.reduce((n, r) => n + (r.total ?? 0), 0);
    const mine = outages.filter((o) => String(o.checkId) === String(c._id));
    return {
      checkId: String(c._id),
      name: c.name,
      url: c.url,
      project: projectName.get(String(c.projectId)) ?? '',
      uptimePercent: total ? round((up / total) * 100) : null,
      checks: total,
      downMinutes: round(rows.reduce((n, r) => n + (r.downMinutes ?? 0), 0), 1),
      incidents: mine.length,
    };
  });
  const up = daily.reduce((n, r) => n + (r.up ?? 0), 0);
  const total = daily.reduce((n, r) => n + (r.total ?? 0), 0);
  const checkName = new Map(checks.map((c) => [String(c._id), c.name]));
  const slos = projects.length
    ? ((await MonitorSlo.find({ taskflowOrganizationId: orgId, projectId: { $in: projects.map((p) => p._id) }, enabled: { $ne: false } }).lean()) as unknown as SloDoc[])
    : [];
  const sloRows = await Promise.all(
    slos.map(async (s) => {
      const st = await sloMonthStatus(s, month, now, tz);
      return { sloId: String(s._id), name: s.name, project: projectName.get(String(s.projectId)) ?? '', objective: st.objective as string, target: s.target, value: st.value as number | null, met: st.met as boolean | null };
    })
  );
  return {
    client: { _id: String(account._id), name: account.name },
    month,
    timeZone: tz,
    from,
    to,
    ended: to.getTime() <= now.getTime(),
    uptimePercent: total ? round((up / total) * 100) : null,
    downMinutes: round(checkRows.reduce((n, c) => n + c.downMinutes, 0), 1),
    incidentCount: outages.length,
    projects: projects.map((p) => ({ _id: String(p._id), name: p.name })),
    checks: checkRows,
    incidents: outages.map((o) => ({
      check: checkName.get(String(o.checkId)) ?? '',
      startedAt: o.startedAt,
      endedAt: o.endedAt ?? null,
      minutes: outageMinutesIn(o, from, to, now),
      reason: o.lastError ?? null,
    })),
    slos: sloRows,
    breachedSlos: sloRows.filter((s) => s.met === false),
  };
}

export async function clientUptimeReport(workspaceId: string | null | undefined, accountId: string, month?: string) {
  const orgId = toOrgOid(requireWorkspaceId(workspaceId));
  if (!validId(accountId)) throw new ApiError(404, 'Client not found');
  const m = month || currentMonth(new Date(), await companyTz(orgId));
  parseMonth(m);
  return buildClientReport(orgId, oid(accountId), m);
}

const fmtTime = (d: Date | string | null, tz: string) =>
  d ? new Intl.DateTimeFormat('en-GB', { timeZone: tz, day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(d)) : 'ongoing';
const pctText = (v: number | null) => (v == null ? 'no data' : `${v.toFixed(3).replace(/\.?0+$/, '')}%`);

export function clientReportLines(r: ClientUptimeReport, company = '') {
  const lines: Parameters<typeof textPages>[0] = [
    { text: `Uptime report: ${r.client.name}`, size: 18, bold: true },
    { text: `${r.month}${company ? `, from ${company}` : ''} (times in ${r.timeZone})`, size: 10, gap: 2 },
    { text: 'Summary', size: 13, bold: true, gap: 10 },
    { text: 'Uptime', right: pctText(r.uptimePercent) },
    { text: 'Downtime', right: `${r.downMinutes} min` },
    { text: 'Incidents', right: String(r.incidentCount) },
  ];
  if (!r.ended) lines.push({ text: 'The month is still running, so these figures are so far.', size: 9 });
  lines.push({ text: 'By check', size: 13, bold: true, gap: 10 });
  if (!r.checks.length) lines.push({ text: 'No uptime checks for this client.' });
  for (const c of r.checks) lines.push({ text: `${c.name}${c.project ? ` (${c.project})` : ''}`.slice(0, 80), right: `${pctText(c.uptimePercent)}  ${c.downMinutes} min down  ${c.incidents} incidents` });
  if (r.slos.length) {
    lines.push({ text: 'Service level objectives', size: 13, bold: true, gap: 10 });
    for (const s of r.slos) lines.push({ text: `${s.name}: ${s.objective}`.slice(0, 80), right: `${pctText(s.value)} ${s.met === false ? 'missed' : s.met ? 'met' : ''}`.trim() });
  }
  lines.push({ text: 'Incidents', size: 13, bold: true, gap: 10 });
  if (!r.incidents.length) lines.push({ text: 'No incidents this month.' });
  for (const i of r.incidents) lines.push({ text: `${fmtTime(i.startedAt, r.timeZone)} to ${fmtTime(i.endedAt, r.timeZone)}  ${i.check}`.slice(0, 90), right: `${i.minutes} min` });
  return lines;
}

export function clientReportPdf(r: ClientUptimeReport, company = ''): Buffer {
  return buildPdf(textPages(clientReportLines(r, company)), { title: `Uptime report ${r.client.name} ${r.month}` });
}

export async function clientUptimeReportPdf(workspaceId: string | null | undefined, accountId: string, month?: string) {
  const r = await clientUptimeReport(workspaceId, accountId, month);
  const brand = await brandOf(toOrgOid(requireWorkspaceId(workspaceId)));
  return { report: r, pdf: clientReportPdf(r, brand.name), filename: `uptime-${r.client.name.replace(/[^A-Za-z0-9]+/g, '-').toLowerCase()}-${r.month}.pdf` };
}

const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** Emails the report as a PDF to the addresses given (up to 10). */
export async function emailClientUptimeReport(workspaceId: string | null | undefined, accountId: string, input: Record<string, unknown>) {
  const to = (Array.isArray(input.to) ? input.to : String(input.to ?? '').split(','))
    .map((x) => String(x).trim())
    .filter(Boolean);
  if (!to.length) throw new ApiError(400, 'Give at least one email address to send the report to');
  if (to.length > 10) throw new ApiError(400, 'Up to 10 addresses');
  const bad = to.find((x) => !EMAIL.test(x));
  if (bad) throw new ApiError(400, `${bad} is not an email address`);
  const { report, pdf, filename } = await clientUptimeReportPdf(workspaceId, accountId, input.month ? String(input.month) : undefined);
  const brand = await brandOf(toOrgOid(requireWorkspaceId(workspaceId)));
  const note = input.message ? `<p>${esc(String(input.message).slice(0, 2000))}</p>` : '';
  const html = `<p>Hello,</p>${note}<p>Here is the uptime report for ${esc(report.client.name)} for ${esc(report.month)}: uptime ${esc(pctText(report.uptimePercent))}, ${report.downMinutes} minutes of downtime and ${report.incidentCount} incidents. The full report is attached.</p>`;
  for (const addr of to) {
    await sendCustomerEmail(addr, `Uptime report ${report.month}: ${report.client.name}`, html, [{ filename, content: pdf.toString('base64'), encoding: 'base64', contentType: 'application/pdf' }], brand);
  }
  return { sent: to.length, to, month: report.month };
}

// ── SLA credits ─────────────────────────────────────────────────────────

/** The SLOs of a CRM account's monitored projects that missed their target in a month, for the contract's SLA report. */
export async function sloBreachesForAccount(orgId: unknown, accountId: unknown, month: string, now = new Date()) {
  if (!accountId) return [];
  const org = oid(orgId);
  const projects = await accountMonitorProjects(org, oid(accountId));
  if (!projects.length) return [];
  const tz = await companyTz(org);
  const slos = (await MonitorSlo.find({ taskflowOrganizationId: org, projectId: { $in: projects.map((p) => p._id) }, enabled: { $ne: false } }).lean()) as unknown as SloDoc[];
  const names = new Map(projects.map((p) => [String(p._id), p.name]));
  const out: Array<{ sloId: string; name: string; project: string; objective: string; target: number; value: number }> = [];
  for (const s of slos) {
    const st = await sloMonthStatus(s, month, now, tz);
    if (st.met === false) out.push({ sloId: String(s._id), name: s.name, project: names.get(String(s.projectId)) ?? '', objective: st.objective as string, target: s.target, value: st.value as number });
  }
  return out;
}
