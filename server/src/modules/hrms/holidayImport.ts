/**
 * Import holidays (AUT-262): HR picks a country, state, year and the company location the holidays apply to, sees
 * the list with what is already added, and saves only the rows they tick. A CSV file (date, name, optional, location)
 * goes through the same review. Imported rows keep where they came from (`sourceKey`), so importing again never adds
 * a holiday twice and never changes one HR moved, renamed or deleted after importing it.
 */
import mongoose from 'mongoose';
import { parse } from 'csv-parse/sync';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { logAudit } from '../auditLogs/logAudit';
import { storedHolidayPlaces, storedPublicHolidays } from '../core/referenceData/publicHolidayData';
import type { HolidayType } from '../core/referenceData/holidayRules';
import { CoreCompanySettings } from '../core/models/coreCompanySettings.model';
import { HrmsHoliday } from './models/hrmsPolicy.model';
import { HrmsLeaveRequest } from './models/hrmsLeaveRequest.model';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsPayrollRun } from './models/hrmsPayroll.model';

const MAX_ROWS = 400;
const TYPES: HolidayType[] = ['public', 'bank', 'optional', 'observance'];

export interface ImportRow {
  date: string;
  name: string;
  type?: HolidayType;
  optional?: boolean;
  location?: string;
  sourceKey?: string;
  toBeConfirmed?: boolean;
}

export interface PreviewRow extends ImportRow {
  substitute?: boolean;
  /** Already imported (same source), or a holiday with this name on this day exists for this location. */
  alreadyAdded: boolean;
  /** Another holiday already on this day for this location. */
  sameDay: string | null;
  /** Approved leave or a finished payroll run already counted this day. */
  usedBy: string[];
  /** Ticked when the dialog opens. */
  suggested: boolean;
}

const cleanLocation = (v: unknown) => (typeof v === 'string' ? v.trim().slice(0, 60) : '');
const dayStart = (d: string) => new Date(`${d}T00:00:00.000Z`);
const isDay = (d: unknown): boolean => typeof d === 'string' && /^\d{4}-\d\d-\d\d$/.test(d) && !Number.isNaN(dayStart(d).getTime()) && dayStart(d).toISOString().startsWith(d);
const locationFilter = (location: string) => (location ? { location } : { $or: [{ location: null }, { location: '' }, { location: { $exists: false } }] });

/** Countries and states with saved public holidays (AUT-417), and the company's own country and state to start from. */
export async function importPlaces(workspaceId: string | null | undefined) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const company = await CoreCompanySettings.findOne({ taskflowOrganizationId: orgOid }).select('countryCode stateCode').lean();
  const country = company?.countryCode ?? null;
  // Region codes are "IN-KL"; the holiday rules use the part after the dash.
  const state = company?.stateCode ? String(company.stateCode).split('-').pop() ?? null : null;
  return { places: await storedHolidayPlaces(), defaults: { country, state } };
}

/** What leave and payroll already counted on each day, so HR knows before adding a holiday there. */
async function usageByDay(orgOid: mongoose.Types.ObjectId, days: string[], location: string): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (!days.length) return out;
  const sorted = [...days].sort();
  const from = dayStart(sorted[0]);
  const to = new Date(dayStart(sorted[sorted.length - 1]).getTime() + 86_400_000);
  const employeeFilter: Record<string, unknown> = { taskflowOrganizationId: orgOid };
  if (location) employeeFilter.location = location;
  const employeeIds = location ? (await HrmsEmployee.find(employeeFilter).select('_id').lean()).map((e) => e._id) : null;
  const leave = await HrmsLeaveRequest.find({
    taskflowOrganizationId: orgOid,
    status: 'approved',
    startDate: { $lt: to },
    endDate: { $gte: from },
    ...(employeeIds ? { employeeId: { $in: employeeIds } } : {}),
  })
    .select('startDate endDate')
    .lean();
  const periods = [...new Set(days.map((d) => d.slice(0, 7)))];
  const runs = await HrmsPayrollRun.find({ taskflowOrganizationId: orgOid, period: { $in: periods }, status: { $in: ['finalized', 'paid'] } })
    .select('period status')
    .lean();
  for (const d of days) {
    const t = dayStart(d).getTime();
    const notes: string[] = [];
    const onLeave = leave.filter((l) => new Date(l.startDate).getTime() <= t + 86_399_999 && new Date(l.endDate).getTime() >= t).length;
    if (onLeave) notes.push(onLeave === 1 ? '1 approved leave request covers this day' : `${onLeave} approved leave requests cover this day`);
    const run = runs.find((r) => r.period === d.slice(0, 7));
    if (run) notes.push(`The ${run.period} payroll run is ${run.status}`);
    if (notes.length) out.set(d, notes);
  }
  return out;
}

async function review(orgOid: mongoose.Types.ObjectId, rows: Array<ImportRow & { substitute?: boolean }>, location: string): Promise<PreviewRow[]> {
  const days = [...new Set(rows.map((r) => r.date))];
  const existing = await HrmsHoliday.find({ taskflowOrganizationId: orgOid, $or: [{ sourceKey: { $in: rows.map((r) => r.sourceKey).filter(Boolean) } }, { date: { $in: days.map(dayStart) } }] })
    .select('date name location sourceKey')
    .lean();
  const usage = await usageByDay(orgOid, days, location);
  return rows.map((r) => {
    const loc = r.location ?? location;
    const here = existing.filter((h) => (h.location ?? '') === loc);
    const bySource = r.sourceKey ? here.find((h) => h.sourceKey === r.sourceKey) : undefined;
    const sameDayRows = here.filter((h) => new Date(h.date).toISOString().slice(0, 10) === r.date);
    const sameName = sameDayRows.find((h) => h.name.trim().toLowerCase() === r.name.trim().toLowerCase());
    const alreadyAdded = !!(bySource || sameName);
    const other = sameDayRows.find((h) => h !== sameName);
    return {
      ...r,
      location: loc,
      alreadyAdded,
      sameDay: !alreadyAdded && other ? other.name : null,
      usedBy: usage.get(r.date) ?? [],
      suggested: !alreadyAdded && !other && (r.type === undefined || r.type === 'public' || r.type === 'bank'),
    };
  });
}

/**
 * The public holidays of a country (and state) in a year, marked with what is already added for that location. They
 * come from the list a platform administrator keeps as data (AUT-417), not from a file in the code.
 */
export async function previewPublicHolidays(workspaceId: string | null | undefined, q: { country?: unknown; state?: unknown; year?: unknown; location?: unknown }) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const year = Number(q.year);
  const location = cleanLocation(q.location);
  const rows = (await storedPublicHolidays(q.country, q.state, year)).map((h) => ({
    date: h.date,
    name: h.name,
    type: h.type,
    optional: h.type === 'optional' || h.type === 'observance',
    sourceKey: h.sourceKey,
    substitute: h.substitute,
    toBeConfirmed: false,
  }));
  return { rows: await review(orgOid, rows, location), leftOut: 0 };
}

const truthy = (v: unknown) => /^(y|yes|true|1|optional)$/i.test(String(v ?? '').trim());

/** Reads a CSV file of holidays (date, name, optional, location; "to be confirmed" if present) for review. */
export async function previewCsvHolidays(workspaceId: string | null | undefined, body: { csv?: unknown; location?: unknown }) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const text = String(body.csv ?? '');
  if (!text.trim()) throw new ApiError(400, 'The file is empty');
  if (text.length > 200_000) throw new ApiError(400, 'The file is too large; keep it to one year of holidays');
  let records: Record<string, string>[];
  try {
    records = parse(text, { columns: (h: string[]) => h.map((c) => c.trim().toLowerCase().replace(/[^a-z]+/g, ' ').trim()), skip_empty_lines: true, trim: true, bom: true, relax_column_count: true });
  } catch {
    throw new ApiError(400, 'The file could not be read as CSV');
  }
  if (!records.length) throw new ApiError(400, 'The file has no rows');
  if (records.length > MAX_ROWS) throw new ApiError(400, `Import up to ${MAX_ROWS} holidays at a time`);
  if (!('date' in records[0]) || !('name' in records[0])) throw new ApiError(400, 'The file needs a header row with at least date and name columns');
  const location = cleanLocation(body.location);
  const errors: Array<{ line: number; message: string }> = [];
  const rows: ImportRow[] = [];
  records.forEach((rec, i) => {
    const line = i + 2;
    const date = toIsoDay(rec.date);
    const name = String(rec.name ?? '').trim().slice(0, 80);
    if (!date) return errors.push({ line, message: `“${rec.date ?? ''}” is not a date (use YYYY-MM-DD)` });
    if (!name) return errors.push({ line, message: 'Name is empty' });
    const loc = rec.location !== undefined && rec.location !== '' ? cleanLocation(rec.location) : location;
    rows.push({
      date,
      name,
      optional: truthy(rec.optional),
      location: loc,
      sourceKey: `csv:${date}:${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
      toBeConfirmed: truthy(rec['to be confirmed'] ?? rec.tbc),
    });
  });
  return { rows: await review(orgOid, rows, location), errors };
}

/** YYYY-MM-DD, or DD-MM-YYYY / DD/MM/YYYY as Indian lists often write it. */
function toIsoDay(v: unknown): string | null {
  const s = String(v ?? '').trim();
  if (isDay(s)) return s;
  const m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
  if (!m) return null;
  const d = `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return isDay(d) ? d : null;
}

/** Saves the rows HR ticked. Rows already imported (same source, or same name on the same day and location) are skipped. */
export async function importHolidays(workspaceId: string | null | undefined, body: { rows?: unknown; location?: unknown; source?: unknown }, actorId?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const input = Array.isArray(body.rows) ? (body.rows as Record<string, unknown>[]) : [];
  if (!input.length) throw new ApiError(400, 'Tick at least one holiday to add');
  if (input.length > MAX_ROWS) throw new ApiError(400, `Import up to ${MAX_ROWS} holidays at a time`);
  const location = cleanLocation(body.location);
  const source = body.source === 'csv' ? 'csv' : 'holidays';
  let added = 0;
  let skipped = 0;
  for (const r of input) {
    const date = String(r.date ?? '');
    const name = String(r.name ?? '').trim().slice(0, 80);
    if (!isDay(date) || !name) throw new ApiError(400, 'Each holiday needs a date (YYYY-MM-DD) and a name');
    const loc = r.location !== undefined ? cleanLocation(r.location) : location;
    const sourceKey = typeof r.sourceKey === 'string' && r.sourceKey ? r.sourceKey.slice(0, 200) : undefined;
    const type = TYPES.includes(r.type as HolidayType) ? (r.type as HolidayType) : undefined;
    const dup = await HrmsHoliday.exists({
      taskflowOrganizationId: orgOid,
      $and: [locationFilter(loc), { $or: [...(sourceKey ? [{ sourceKey }] : []), { date: dayStart(date), name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }] }],
    });
    if (dup) {
      skipped++;
      continue;
    }
    await HrmsHoliday.create({
      taskflowOrganizationId: orgOid,
      date: dayStart(date),
      name,
      optional: typeof r.optional === 'boolean' ? r.optional : type === 'optional' || type === 'observance',
      location: loc || undefined,
      type,
      source: sourceKey?.startsWith('csv:') ? 'csv' : source,
      sourceKey,
      toBeConfirmed: r.toBeConfirmed === true,
    });
    added++;
  }
  logAudit({ userId: actorId, action: 'hr.holidays.import', resourceType: 'holiday', resourceId: String(orgOid), meta: { added, skipped, location: location || null, source } });
  return { added, skipped };
}
