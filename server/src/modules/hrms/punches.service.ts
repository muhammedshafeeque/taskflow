/**
 * Clock in/out and biometric attendance (AUT-58). People clock in and out from Me; HR imports device or CSV exports
 * (employee code + timestamp) and corrects punches with a reason. Each day's punches are summed into that day's
 * attendance (worked hours, first in, last out) and flagged for late arrival, early leaving and missing punches
 * against the person's shift, or the default workday for people without one.
 */
import crypto from 'crypto';
import mongoose from 'mongoose';
import { parse } from 'csv-parse/sync';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { logAudit } from '../auditLogs/logAudit';
import { CoreCompanySettings } from '../core/models/coreCompanySettings.model';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsAttendance } from './models/hrmsAttendance.model';
import { HrmsHoliday, HrmsSettings } from './models/hrmsPolicy.model';
import { HrmsPunch, HrmsPunchImport, type PunchSource } from './models/hrmsPunch.model';
import { loadShiftCalendar, type ShiftCalendar } from './shiftCalendar';
import { type Reach, assertReaches, employeeFilter, reaches } from './dataScope';
import { type DateOrder, type PunchKind, kindFrom, minuteText, parseTimestamp, summarizeDay, wallClock, windowOf, zoneOr, zonedToUtc } from './punchTime';

type Oid = mongoose.Types.ObjectId;
const DAY = 86_400_000;
const HALF = 12 * 3_600_000;
/** An early-morning punch up to this long after an overnight shift ends still belongs to the night before. */
const OVERNIGHT_SPILL = 4 * 60;
const MAX_ROWS = 20_000;
const MAX_BYTES = 3_000_000;
const oid = (id: unknown) => new mongoose.Types.ObjectId(String(id));
const dayDate = (ymd: string) => new Date(`${ymd}T00:00:00Z`);
const ymdOf = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (ymd: string, n: number) => ymdOf(new Date(dayDate(ymd).getTime() + n * DAY));

interface Ctx {
  orgOid: Oid;
  tz: string;
  grace: number;
  defaultStart: string;
  defaultEnd: string;
}

async function context(workspaceId: string | null | undefined): Promise<Ctx> {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const [company, settings] = await Promise.all([
    CoreCompanySettings.findOne({ taskflowOrganizationId: orgOid }).select('timezone').lean(),
    HrmsSettings.findOne({ taskflowOrganizationId: orgOid }).select('punchGraceMinutes defaultStartTime defaultEndTime').lean(),
  ]);
  return {
    orgOid,
    tz: zoneOr(company?.timezone),
    grace: settings?.punchGraceMinutes ?? 10,
    defaultStart: settings?.defaultStartTime ?? '',
    defaultEnd: settings?.defaultEndTime ?? '',
  };
}

/** The HR day a punch counts for: its local day, or the day before when it ends that night's overnight shift. */
function dayFor(at: Date, employeeId: unknown, ctx: Ctx, calendar: ShiftCalendar): string {
  const { ymd, minutes } = wallClock(at, ctx.tz);
  const before = addDays(ymd, -1);
  const plan = calendar.dayPlan(employeeId, before);
  if (plan.shift?.crossesMidnight && !plan.off) {
    const window = windowOf(plan.shift.startTime, plan.shift.endTime)!;
    if (minutes + 24 * 60 <= window.end + OVERNIGHT_SPILL) return before;
  }
  return ymd;
}

/** Re-sum these days from their punches into attendance. */
export async function recomputeDays(ctx: Ctx, days: Array<{ employeeId: unknown; day: string }>) {
  const unique = [...new Map(days.map((d) => [`${d.employeeId}|${d.day}`, d])).values()];
  if (!unique.length) return;
  const ids = [...new Set(unique.map((d) => String(d.employeeId)))];
  const sorted = unique.map((d) => d.day).sort();
  const from = dayDate(sorted[0]);
  const to = dayDate(sorted[sorted.length - 1]);
  const [calendar, employees, holidays] = await Promise.all([
    loadShiftCalendar(ctx.orgOid, ids, from, to),
    HrmsEmployee.find({ _id: { $in: ids.map(oid) } }).select('location').lean(),
    HrmsHoliday.find({ taskflowOrganizationId: ctx.orgOid, optional: false, date: { $gte: new Date(from.getTime() - HALF), $lte: new Date(to.getTime() + HALF) } })
      .select('date location')
      .lean(),
  ]);
  const locationOf = new Map(employees.map((e) => [String(e._id), e.location ?? '']));
  const today = wallClock(new Date(), ctx.tz).ymd;
  for (const { employeeId, day } of unique) {
    const date = dayDate(day);
    const punches = await HrmsPunch.find({ employeeId: oid(employeeId), day: date, voidedAt: null }).select('at kind').lean();
    const plan = calendar.dayPlan(employeeId, day);
    const holiday = holidays.some((h) => new Date(new Date(h.date).getTime() + HALF).toISOString().slice(0, 10) === day && (!h.location || h.location === locationOf.get(String(employeeId))));
    // Late and early only count on a planned working day: the shift's hours, or the default workday without a shift.
    const window = holiday || plan.off ? null : plan.shift ? windowOf(plan.shift.startTime, plan.shift.endTime) : windowOf(ctx.defaultStart, ctx.defaultEnd);
    const dayStart = zonedToUtc(day, 0, 0, 0, ctx.tz).getTime();
    const summary = summarizeDay(
      punches.map((p) => ({ minute: (new Date(p.at).getTime() - dayStart) / 60_000, kind: p.kind as PunchKind })),
      window,
      ctx.grace,
      day >= today
    );
    const filter = { taskflowOrganizationId: ctx.orgOid, employeeId: oid(employeeId), date };
    if (!summary.punchCount) {
      // Every punch voided: forget the punch figures, keep whatever status the day had.
      await HrmsAttendance.updateOne(filter, { $set: { firstIn: null, lastOut: null, workedMinutes: null, punchCount: 0, punchFlags: [], lateMinutes: 0, earlyMinutes: 0 } });
      continue;
    }
    const at = (m: number | null) => (m === null ? null : new Date(dayStart + m * 60_000));
    const $set: Record<string, unknown> = {
      firstIn: at(summary.firstIn),
      lastOut: at(summary.lastOut),
      workedMinutes: summary.workedMinutes,
      punchCount: summary.punchCount,
      punchFlags: summary.flags,
      lateMinutes: summary.lateMinutes,
      earlyMinutes: summary.earlyMinutes,
    };
    // Punches decide hours worked once the day has a complete pair; a day still open keeps what it had.
    if (summary.workedMinutes > 0) $set.hoursWorked = Math.round((summary.workedMinutes / 60) * 100) / 100;
    await HrmsAttendance.updateOne(filter, { $set, $setOnInsert: { status: 'present', source: 'punch' } }, { upsert: true });
  }
}

const PUNCH_FIELDS = 'employeeId at day kind source location reason corrections voidedAt voidReason importId createdAt';

type ShapedPunch = Record<string, unknown> & { _id: unknown; employeeId: unknown; at: Date; day: Date; kind: string; time: string };

function shapePunch(p: Record<string, unknown> & { at: Date; day: Date }, ctx: Ctx): ShapedPunch {
  const dayStart = zonedToUtc(ymdOf(new Date(p.day)), 0, 0, 0, ctx.tz).getTime();
  return { ...p, time: minuteText(Math.round((new Date(p.at).getTime() - dayStart) / 60_000)) } as ShapedPunch;
}

// ── Self: clock in and out ──────────────────────────────────────────────────

function cleanLocation(v: unknown) {
  if (!v || typeof v !== 'object') return null;
  const { lat, lng, accuracy } = v as Record<string, unknown>;
  const la = Number(lat);
  const ln = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(ln) || Math.abs(la) > 90 || Math.abs(ln) > 180) throw new ApiError(400, 'Location must be a latitude and longitude');
  const acc = Number(accuracy);
  return { lat: la, lng: ln, ...(Number.isFinite(acc) && acc >= 0 ? { accuracy: Math.round(acc) } : {}) };
}

/** Today's punches and where the person stands (clocked in or not). */
export async function myClock(workspaceId: string | null | undefined, employee: { _id: unknown }, now = new Date()) {
  const ctx = await context(workspaceId);
  const calendar = await loadShiftCalendar(ctx.orgOid, [employee._id], new Date(now.getTime() - 2 * DAY), new Date(now.getTime() + DAY));
  const day = dayFor(now, employee._id, ctx, calendar);
  const [punches, attendance] = await Promise.all([
    HrmsPunch.find({ employeeId: employee._id, day: dayDate(day), voidedAt: null }).select(PUNCH_FIELDS).sort({ at: 1 }).lean(),
    HrmsAttendance.findOne({ employeeId: employee._id, date: dayDate(day) }).lean(),
  ]);
  const summary = summarizeDay(
    punches.map((p) => ({ minute: Math.round((new Date(p.at).getTime() - zonedToUtc(day, 0, 0, 0, ctx.tz).getTime()) / 60_000), kind: p.kind as PunchKind })),
    null,
    0,
    true
  );
  const last = punches[punches.length - 1];
  const clockedIn = Boolean(last) && (last.kind === 'in' || (last.kind === 'auto' && summary.punchCount % 2 === 1));
  return {
    day,
    timeZone: ctx.tz,
    clockedIn,
    since: clockedIn ? last.at : null,
    workedMinutes: summary.workedMinutes,
    punches: punches.map((p) => shapePunch(p as never, ctx)),
    attendance,
  };
}

export async function clock(workspaceId: string | null | undefined, employee: { _id: unknown }, action: unknown, location: unknown, userId: string, now = new Date()) {
  if (action !== 'in' && action !== 'out') throw new ApiError(400, 'Clock "in" or "out"');
  const ctx = await context(workspaceId);
  const state = await myClock(workspaceId, employee, now);
  if (action === 'in' && state.clockedIn) throw new ApiError(409, `You are already clocked in since ${minuteText(Math.round((new Date(state.since!).getTime() - zonedToUtc(state.day, 0, 0, 0, ctx.tz).getTime()) / 60_000))}`);
  if (action === 'out' && !state.clockedIn) throw new ApiError(409, 'You are not clocked in');
  const at = new Date(Math.floor(now.getTime() / 1000) * 1000);
  try {
    await HrmsPunch.create({ taskflowOrganizationId: ctx.orgOid, employeeId: employee._id, at, day: dayDate(state.day), kind: action, source: 'self', location: cleanLocation(location), createdBy: userId });
  } catch (err) {
    if ((err as { code?: number }).code === 11000) throw new ApiError(409, 'You just clocked. Try again in a second.');
    throw err;
  }
  await recomputeDays(ctx, [{ employeeId: employee._id, day: state.day }]);
  return myClock(workspaceId, employee, now);
}

// ── HR: punches, exceptions, corrections ────────────────────────────────────

function dayRange(from?: unknown, to?: unknown) {
  const f = from ? String(from).slice(0, 10) : '';
  const t = to ? String(to).slice(0, 10) : '';
  const ok = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s);
  if ((f && !ok(f)) || (t && !ok(t))) throw new ApiError(400, 'Dates must look like 2026-12-02');
  return { from: f ? dayDate(f) : null, to: t ? dayDate(t) : null };
}

export async function listPunches(workspaceId: string | null | undefined, query: { employeeId?: string; from?: string; to?: string; includeVoided?: string } = {}, reach: Reach = null) {
  const ctx = await context(workspaceId);
  const { from, to } = dayRange(query.from, query.to);
  const filter: Record<string, unknown> = { taskflowOrganizationId: ctx.orgOid, ...employeeFilter(reach, 'employeeId') };
  if (query.employeeId) {
    if (!reaches(reach, query.employeeId) || !mongoose.isValidObjectId(query.employeeId)) return [];
    filter.employeeId = oid(query.employeeId);
  }
  if (from || to) filter.day = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
  if (query.includeVoided !== 'true') filter.voidedAt = null;
  const rows = await HrmsPunch.find(filter).select(PUNCH_FIELDS).populate('employeeId', 'name employeeCode').populate('corrections.changedBy', 'name').sort({ at: -1 }).limit(1000).lean();
  return rows.map((p) => shapePunch(p as never, ctx));
}

/** Days HR should look at: late, early or missing punches. */
export async function punchExceptions(workspaceId: string | null | undefined, query: { from?: string; to?: string; flag?: string } = {}, reach: Reach = null): Promise<Array<Record<string, unknown>>> {
  const ctx = await context(workspaceId);
  const { from, to } = dayRange(query.from, query.to);
  const filter: Record<string, unknown> = { taskflowOrganizationId: ctx.orgOid, ...employeeFilter(reach, 'employeeId') };
  filter.punchFlags = query.flag ? String(query.flag) : { $ne: [] };
  if (from || to) filter.date = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
  const rows = await HrmsAttendance.find(filter).populate('employeeId', 'name employeeCode department').sort({ date: -1 }).limit(500).lean();
  return rows.map((a) => ({
    ...(a as unknown as Record<string, unknown>),
    firstInText: a.firstIn ? minuteText(wallClock(new Date(a.firstIn), ctx.tz).minutes) : null,
    lastOutText: a.lastOut ? minuteText(wallClock(new Date(a.lastOut), ctx.tz).minutes) : null,
  }));
}

/** "2026-12-02T09:05" (workspace time) or a full ISO instant. */
function instantFrom(v: unknown, tz: string): Date {
  const s = String(v ?? '').trim();
  const local = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  const d = local ? zonedToUtc(local[1], Number(local[2]), Number(local[3]), Number(local[4] ?? 0), tz) : new Date(s);
  if (!s || Number.isNaN(d.getTime())) throw new ApiError(400, 'Time must look like 2026-12-02T09:05');
  if (d.getTime() > Date.now() + 60_000) throw new ApiError(400, 'A punch cannot be in the future');
  return new Date(Math.floor(d.getTime() / 1000) * 1000);
}

function needReason(v: unknown): string {
  const r = String(v ?? '').trim();
  if (!r) throw new ApiError(400, 'Give a reason for the correction');
  return r.slice(0, 500);
}

export async function addPunch(workspaceId: string | null | undefined, input: Record<string, unknown>, userId: string, reach: Reach = null) {
  assertReaches(reach, input.employeeId);
  const ctx = await context(workspaceId);
  if (!mongoose.isValidObjectId(input.employeeId)) throw new ApiError(404, 'Employee not found');
  const employee = await HrmsEmployee.findOne({ _id: input.employeeId, taskflowOrganizationId: ctx.orgOid }).select('_id').lean();
  if (!employee) throw new ApiError(404, 'Employee not found');
  const reason = needReason(input.reason);
  const at = instantFrom(input.at, ctx.tz);
  const kind = input.kind === 'in' || input.kind === 'out' ? input.kind : 'auto';
  const calendar = await loadShiftCalendar(ctx.orgOid, [employee._id], new Date(at.getTime() - 2 * DAY), new Date(at.getTime() + DAY));
  const day = dayFor(at, employee._id, ctx, calendar);
  let punch;
  try {
    punch = await HrmsPunch.create({ taskflowOrganizationId: ctx.orgOid, employeeId: employee._id, at, day: dayDate(day), kind, source: 'hr', reason, createdBy: userId });
  } catch (err) {
    if ((err as { code?: number }).code === 11000) throw new ApiError(409, 'This person already has a punch at that exact time');
    throw err;
  }
  await recomputeDays(ctx, [{ employeeId: employee._id, day }]);
  logAudit({ userId, action: 'hr.punch.add', resourceType: 'employee', resourceId: String(employee._id), meta: { punchId: String(punch._id), at: at.toISOString(), kind, reason } });
  return shapePunch(punch.toObject() as never, ctx);
}

/** Move a punch's time or change in/out. The earlier values stay in `corrections`. */
export async function correctPunch(workspaceId: string | null | undefined, id: string, input: Record<string, unknown>, userId: string, reach: Reach = null) {
  const ctx = await context(workspaceId);
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Punch not found');
  const punch = await HrmsPunch.findOne({ _id: id, taskflowOrganizationId: ctx.orgOid });
  if (!punch || !reaches(reach, punch.employeeId)) throw new ApiError(404, 'Punch not found');
  if (punch.voidedAt) throw new ApiError(409, 'This punch was voided');
  const reason = needReason(input.reason);
  const at = input.at !== undefined ? instantFrom(input.at, ctx.tz) : punch.at;
  const kind = input.kind === 'in' || input.kind === 'out' || input.kind === 'auto' ? (input.kind as PunchKind) : punch.kind;
  if (at.getTime() === punch.at.getTime() && kind === punch.kind) throw new ApiError(400, 'Nothing to change');
  const oldDay = ymdOf(punch.day);
  const calendar = await loadShiftCalendar(ctx.orgOid, [punch.employeeId], new Date(at.getTime() - 2 * DAY), new Date(at.getTime() + DAY));
  const day = dayFor(at, punch.employeeId, ctx, calendar);
  const before = { at: punch.at, kind: punch.kind };
  punch.corrections.push({ at: punch.at, kind: punch.kind, changedAt: new Date(), changedBy: oid(userId), reason });
  punch.set({ at, kind, day: dayDate(day) });
  try {
    await punch.save();
  } catch (err) {
    if ((err as { code?: number }).code === 11000) throw new ApiError(409, 'This person already has a punch at that exact time');
    throw err;
  }
  await recomputeDays(ctx, [
    { employeeId: punch.employeeId, day: oldDay },
    { employeeId: punch.employeeId, day },
  ]);
  logAudit({
    userId,
    action: 'hr.punch.correct',
    resourceType: 'employee',
    resourceId: String(punch.employeeId),
    meta: { punchId: id, from: { at: before.at.toISOString(), kind: before.kind }, to: { at: at.toISOString(), kind }, reason },
  });
  return shapePunch(punch.toObject() as never, ctx);
}

export async function voidPunch(workspaceId: string | null | undefined, id: string, input: Record<string, unknown>, userId: string, reach: Reach = null) {
  const ctx = await context(workspaceId);
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Punch not found');
  const reason = needReason(input.reason);
  const punch = await HrmsPunch.findOneAndUpdate(
    { _id: id, taskflowOrganizationId: ctx.orgOid, voidedAt: null, ...employeeFilter(reach, 'employeeId') },
    { $set: { voidedAt: new Date(), voidedBy: oid(userId), voidReason: reason } },
    { new: true }
  ).lean();
  if (!punch) throw new ApiError(404, 'Punch not found, or already voided');
  await recomputeDays(ctx, [{ employeeId: punch.employeeId, day: ymdOf(punch.day) }]);
  logAudit({ userId, action: 'hr.punch.void', resourceType: 'employee', resourceId: String(punch.employeeId), meta: { punchId: id, at: new Date(punch.at).toISOString(), kind: punch.kind, reason } });
  return shapePunch(punch as never, ctx);
}

// ── HR: biometric / CSV import ──────────────────────────────────────────────

type ParsedRow = { row: number; code: string; at: Date; kind: PunchKind };
type Problem = { row: number; code?: string; value?: string; reason: string };

const HEADER = {
  code: /^(emp(loyee)?[ _.-]?(code|no|id|number)?|code|badge|user[ _]?id|enroll(ment)?[ _]?(no|id)?|ac[ _-]?no|id|person[ _]?id|staff[ _]?(no|id))$/i,
  timestamp: /^(time[ _]?stamp|date[ _]?time|punch[ _]?(time|date)?|check[ _]?time|log[ _]?time|clock[ _]?time|attendance[ _]?time)$/i,
  date: /^(date|punch[ _]?date|log[ _]?date)$/i,
  time: /^(time|punch[ _]?time|log[ _]?time)$/i,
  kind: /^(direction|type|state|status|in[ _/]?out|io|check[ _]?type|punch[ _]?type|event)$/i,
};

/** Reads a device or CSV export into rows of (code, time, in/out). Tab, comma and semicolon files; with or without a header. */
export function parsePunchFile(text: string, order: DateOrder, tz: string): { rows: ParsedRow[]; invalid: Problem[]; total: number } {
  if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) throw new ApiError(400, 'The file is too large (3 MB at most)');
  const firstLine = text.split(/\r?\n/).find((l) => l.trim()) ?? '';
  const delimiter = ['\t', ',', ';'].map((d) => [d, firstLine.split(d).length] as const).sort((a, b) => b[1] - a[1])[0][0];
  const records = parse(text, { delimiter, relax_column_count: true, relax_quotes: true, skip_empty_lines: true, trim: true, bom: true }) as string[][];
  if (records.length > MAX_ROWS + 1) throw new ApiError(400, `Up to ${MAX_ROWS} punches per file`);
  const head = records[0] ?? [];
  const hasHeader = head.some((c) => /[a-z]{3,}/i.test(c)) && !head.some((c) => parseTimestamp(c, order, tz));
  const find = (re: RegExp) => (hasHeader ? head.findIndex((c) => re.test(c.trim())) : -1);
  let codeCol = 0;
  let tsCol = 1;
  let dateCol = -1;
  let timeCol = -1;
  let kindCol = -1;
  if (hasHeader) {
    codeCol = find(HEADER.code);
    tsCol = find(HEADER.timestamp);
    dateCol = find(HEADER.date);
    timeCol = find(HEADER.time);
    kindCol = find(HEADER.kind);
    if (codeCol < 0) throw new ApiError(400, `No employee code column. Name one of the columns "Employee code" (columns found: ${head.join(', ')})`);
    if (tsCol < 0 && (dateCol < 0 || timeCol < 0)) throw new ApiError(400, `No time column. Name one "Timestamp", or use "Date" and "Time" columns (columns found: ${head.join(', ')})`);
    if (tsCol >= 0) dateCol = timeCol = -1;
  }
  const rows: ParsedRow[] = [];
  const invalid: Problem[] = [];
  const body = hasHeader ? records.slice(1) : records;
  body.forEach((cells, i) => {
    const row = i + (hasHeader ? 2 : 1);
    const code = String(cells[codeCol] ?? '').trim();
    let raw = tsCol >= 0 ? String(cells[tsCol] ?? '') : `${cells[dateCol] ?? ''} ${cells[timeCol] ?? ''}`;
    // Headerless "code, date, time": join the date and time.
    if (!hasHeader && /^\S+$/.test(raw.trim()) && cells[2] && /^\d{1,2}:\d{2}/.test(cells[2].trim())) raw = `${raw} ${cells[2]}`;
    if (!code) return invalid.push({ row, value: cells.join(' '), reason: 'No employee code' });
    const at = parseTimestamp(raw, order, tz);
    if (!at) return invalid.push({ row, code, value: raw.trim(), reason: 'Unreadable date or time' });
    if (at.getTime() > Date.now() + 5 * 60_000) return invalid.push({ row, code, value: raw.trim(), reason: 'In the future' });
    const headerlessKind = !hasHeader ? cells.slice(2).map(kindFrom).find((k, j) => k !== 'auto' && !/^\d+$/.test(cells[2 + j] ?? '')) : undefined;
    rows.push({ row, code, at: new Date(Math.floor(at.getTime() / 1000) * 1000), kind: kindCol >= 0 ? kindFrom(cells[kindCol]) : (headerlessKind ?? 'auto') });
  });
  return { rows, invalid, total: body.length };
}

/** Match rows to employees, drop repeats inside the file, and find which are already imported. */
async function plan(ctx: Ctx, text: string, order: DateOrder, reach: Reach) {
  const { rows, invalid, total } = parsePunchFile(text, order, ctx.tz);
  const codes = [...new Set(rows.map((r) => r.code.toLowerCase()))];
  const employees = await HrmsEmployee.find({ taskflowOrganizationId: ctx.orgOid, employeeCode: { $in: codes.map((c) => new RegExp(`^${c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')) } })
    .select('name employeeCode status')
    .lean();
  const byCode = new Map(employees.map((e) => [String(e.employeeCode).toLowerCase(), e]));
  const unmatched: Problem[] = [];
  const matched: Array<ParsedRow & { employeeId: Oid }> = [];
  const seen = new Set<string>();
  let repeats = 0;
  for (const r of rows) {
    const e = byCode.get(r.code.toLowerCase());
    if (!e) unmatched.push({ row: r.row, code: r.code, reason: 'No employee with this code' });
    else if (!reaches(reach, e._id)) unmatched.push({ row: r.row, code: r.code, reason: 'Outside your HR access' });
    else {
      const key = `${e._id}|${r.at.getTime()}`;
      if (seen.has(key)) repeats++;
      else {
        seen.add(key);
        matched.push({ ...r, employeeId: e._id as Oid });
      }
    }
  }
  const existing = matched.length
    ? await HrmsPunch.find({ $or: [...new Set(matched.map((m) => String(m.employeeId)))].map((id) => ({ employeeId: oid(id), at: { $in: matched.filter((m) => String(m.employeeId) === id).map((m) => m.at) } })) })
        .select('employeeId at')
        .lean()
    : [];
  const done = new Set(existing.map((p) => `${p.employeeId}|${new Date(p.at).getTime()}`));
  const fresh = matched.filter((m) => !done.has(`${m.employeeId}|${m.at.getTime()}`));
  const perEmployee = new Map<string, { employeeId: string; name: string; code: string; punches: number }>();
  for (const m of fresh) {
    const e = byCode.get(m.code.toLowerCase())!;
    const t = perEmployee.get(String(e._id)) ?? { employeeId: String(e._id), name: e.name, code: e.employeeCode, punches: 0 };
    t.punches++;
    perEmployee.set(String(e._id), t);
  }
  const times = fresh.map((m) => m.at.getTime());
  return {
    fresh,
    summary: {
      rows: total,
      readable: rows.length,
      matched: matched.length,
      toImport: fresh.length,
      alreadyImported: matched.length - fresh.length + repeats,
      unmatchedCount: unmatched.length,
      invalidCount: invalid.length,
      unmatched: unmatched.slice(0, 200),
      invalid: invalid.slice(0, 200),
      employees: [...perEmployee.values()].sort((a, b) => a.name.localeCompare(b.name)),
      from: times.length ? new Date(Math.min(...times)) : null,
      to: times.length ? new Date(Math.max(...times)) : null,
      timeZone: ctx.tz,
    },
  };
}

const orderOf = (v: unknown): DateOrder => (v === 'MDY' || v === 'YMD' ? v : 'DMY');

export async function previewPunchImport(workspaceId: string | null | undefined, input: { csv?: unknown; dateOrder?: unknown }, reach: Reach = null) {
  const ctx = await context(workspaceId);
  const text = String(input.csv ?? '');
  if (!text.trim()) throw new ApiError(400, 'The file is empty');
  return (await plan(ctx, text, orderOf(input.dateOrder), reach)).summary;
}

export async function importPunches(workspaceId: string | null | undefined, input: { csv?: unknown; dateOrder?: unknown; fileName?: unknown }, userId: string, reach: Reach = null) {
  const ctx = await context(workspaceId);
  const text = String(input.csv ?? '');
  if (!text.trim()) throw new ApiError(400, 'The file is empty');
  const { fresh, summary } = await plan(ctx, text, orderOf(input.dateOrder), reach);
  const batch = await HrmsPunchImport.create({
    taskflowOrganizationId: ctx.orgOid,
    fileName: String(input.fileName ?? '').slice(0, 200),
    fileHash: crypto.createHash('sha256').update(text).digest('hex'),
    rows: summary.rows,
    unmatched: summary.unmatchedCount,
    invalid: summary.invalidCount,
    importedBy: userId,
  });
  const ids = [...new Set(fresh.map((f) => String(f.employeeId)))];
  const range = fresh.length ? { from: new Date(Math.min(...fresh.map((f) => f.at.getTime())) - 2 * DAY), to: new Date(Math.max(...fresh.map((f) => f.at.getTime())) + DAY) } : null;
  const calendar = range ? await loadShiftCalendar(ctx.orgOid, ids, range.from, range.to) : null;
  const docs = fresh.map((f) => ({
    taskflowOrganizationId: ctx.orgOid,
    employeeId: f.employeeId,
    at: f.at,
    day: dayDate(dayFor(f.at, f.employeeId, ctx, calendar!)),
    kind: f.kind,
    source: 'device' as PunchSource,
    importId: batch._id,
    createdBy: oid(userId),
  }));
  let created = 0;
  if (docs.length) {
    try {
      created = (await HrmsPunch.insertMany(docs, { ordered: false })).length;
    } catch (err) {
      // Someone imported the same punches at the same moment: those are skipped, the rest are in.
      const e = err as { code?: number; insertedDocs?: unknown[]; result?: { insertedCount?: number } };
      if (e.code !== 11000 && !(err as { writeErrors?: unknown[] }).writeErrors) throw err;
      created = e.insertedDocs?.length ?? e.result?.insertedCount ?? 0;
    }
  }
  await recomputeDays(
    ctx,
    docs.map((d) => ({ employeeId: d.employeeId, day: ymdOf(d.day) }))
  );
  const duplicates = summary.alreadyImported + (docs.length - created);
  await HrmsPunchImport.updateOne({ _id: batch._id }, { $set: { created, duplicates } });
  logAudit({ userId, action: 'hr.punch.import', resourceType: 'hr_punch_import', resourceId: String(batch._id), meta: { fileName: input.fileName ?? '', rows: summary.rows, created, duplicates, unmatched: summary.unmatchedCount, invalid: summary.invalidCount } });
  return { ...summary, importId: String(batch._id), created, alreadyImported: duplicates };
}

export async function listPunchImports(workspaceId: string | null | undefined) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  return HrmsPunchImport.find({ taskflowOrganizationId: orgOid }).populate('importedBy', 'name').sort({ createdAt: -1 }).limit(50).lean();
}
