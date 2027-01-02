/**
 * Public holidays as data (AUT-417). Holiday dates change every year and differ by state, so they are kept as rows in
 * the database that a platform administrator adds, edits, deletes or uploads on Core → Standard lists → Public
 * holidays, instead of being read from a file in the code. HR → Holidays → Import reads only these rows.
 *
 * The rules file (lists/holidays.json) is no longer read by imports. An administrator can still copy one year of it
 * into the list as a starting point ("Start from the built-in rules") and correct it from there. Copied rows keep the
 * ids earlier imports used, so holidays a workspace already imported are found again and never added twice.
 */
import mongoose from 'mongoose';
import { parse } from 'csv-parse/sync';
import { ApiError } from '../../../utils/ApiError';
import { logAudit } from '../../auditLogs/logAudit';
import { isPlatformAdmin, type GrantActor } from '../../auth/grantGuard';
import { Country } from '../models/country.model';
import { Region } from '../models/region.model';
import { PublicHoliday, type IPublicHoliday } from '../models/publicHoliday.model';
import type { HolidayType } from './holidayRules';
import { publicHolidays as holidaysFromRules } from './holidays';

const TYPES: HolidayType[] = ['public', 'bank', 'optional', 'observance'];
const MAX_UPLOAD_ROWS = 2000;

export interface StoredPublicHoliday {
  date: string;
  name: string;
  type: HolidayType;
  substitute: boolean;
  sourceKey: string;
  /** "IN" or "IN-KL": who the holiday belongs to. */
  place: string;
}

const upper = (v: unknown) => String(v ?? '').trim().toUpperCase();
const countryCode = (v: unknown) => {
  const c = upper(v);
  if (!/^[A-Z]{2}$/.test(c)) throw new ApiError(400, 'Choose a country');
  return c;
};
/** "KL", "IN-KL" or "" (the whole country). */
const stateCode = (v: unknown) => {
  const s = upper(v).split('-').pop() ?? '';
  if (s && !/^[A-Z0-9]{1,6}$/.test(s)) throw new ApiError(400, 'That is not a state code');
  return s;
};
const yearOf = (v: unknown) => {
  const y = Number(v);
  if (!Number.isInteger(y) || y < 1900 || y > 2099) throw new ApiError(400, 'Choose a year between 1900 and 2099');
  return y;
};
const isDay = (d: string) => /^\d{4}-\d\d-\d\d$/.test(d) && new Date(`${d}T00:00:00Z`).toISOString().startsWith(d);
/** YYYY-MM-DD, or DD-MM-YYYY / DD/MM/YYYY as Indian lists often write it, or an Excel date. */
function dayOf(v: unknown): string | null {
  if (v instanceof Date && !Number.isNaN(v.getTime())) return v.toISOString().slice(0, 10);
  const s = String(v ?? '').trim();
  if (isDay(s)) return s;
  const m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
  if (!m) return null;
  const d = `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return isDay(d) ? d : null;
}
const typeOf = (v: unknown): HolidayType => {
  const t = String(v ?? '').trim().toLowerCase();
  if (!t) return 'public';
  if (TYPES.includes(t as HolidayType)) return t as HolidayType;
  if (/^(y|yes|true|1)$/.test(t)) return 'optional';
  throw new ApiError(400, `“${v}” is not a holiday type (use public, bank, optional or observance)`);
};
const nameOf = (v: unknown) => {
  const n = String(v ?? '').trim().replace(/\s+/g, ' ');
  if (!n) throw new ApiError(400, 'Give the holiday a name');
  if (n.length > 80) throw new ApiError(400, 'A holiday name can be at most 80 characters');
  return n;
};

function assertCanManage(actor: GrantActor) {
  if (!isPlatformAdmin(actor)) throw new ApiError(403, 'Public holidays are shared by the whole server, so only a platform administrator can change them');
}

const toRow = (h: Pick<IPublicHoliday, 'country' | 'state' | 'date' | 'name' | 'type' | 'substitute' | 'sourceKey'>): StoredPublicHoliday => ({
  date: h.date,
  name: h.name,
  type: h.type,
  substitute: h.substitute,
  sourceKey: h.sourceKey,
  place: h.state ? `${h.country}-${h.state}` : h.country,
});

/** Countries and states that have saved holidays, with the years saved, for the import dialog and the admin page. */
export async function storedHolidayPlaces() {
  const groups = await PublicHoliday.aggregate<{ _id: { country: string; state: string }; years: number[] }>([
    { $group: { _id: { country: '$country', state: '$state' }, years: { $addToSet: '$year' } } },
  ]);
  const countries = [...new Set(groups.map((g) => g._id.country))];
  const [countryDocs, regionDocs] = await Promise.all([
    Country.find({ iso2: { $in: countries } }).select('iso2 name').lean(),
    Region.find({ countryCode: { $in: countries } }).select('code name').lean(),
  ]);
  const countryName = new Map(countryDocs.map((c) => [c.iso2, c.name]));
  const regionName = new Map(regionDocs.map((r) => [r.code, r.name]));
  return countries
    .map((code) => {
      const mine = groups.filter((g) => g._id.country === code);
      const years = [...new Set(mine.flatMap((g) => g.years))].sort((a, b) => a - b);
      return {
        code,
        name: countryName.get(code) ?? code,
        years,
        leftOut: 0,
        states: mine
          .filter((g) => g._id.state)
          .map((g) => ({ code: g._id.state, name: regionName.get(`${code}-${g._id.state}`) ?? g._id.state, years: [...g.years].sort((a, b) => a - b) }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The saved public holidays of a country, or of one of its states, in a year: the country's own rows and the state's,
 * with a state row taking the place of a country row of the same name on the same day.
 */
export async function storedPublicHolidays(country: unknown, state: unknown, year: unknown): Promise<StoredPublicHoliday[]> {
  const cc = countryCode(country);
  const sc = stateCode(state);
  const y = yearOf(year);
  const docs = await PublicHoliday.find({ country: cc, year: y, state: { $in: sc ? ['', sc] : [''] } }).lean();
  if (!docs.length) {
    throw new ApiError(404, `No public holidays are saved for that ${sc ? 'state' : 'country'} in ${y} yet. A platform administrator can add them on Core, Standard lists, Public holidays, or you can import a CSV file.`);
  }
  const key = (d: { date: string; name: string }) => `${d.date}|${d.name.trim().toLowerCase()}`;
  const stateKeys = new Set(docs.filter((d) => d.state).map(key));
  return docs
    .filter((d) => d.state || !stateKeys.has(key(d)))
    .map(toRow)
    .sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name));
}

// ── Admin: list, add, edit, delete, upload, copy from the rules ─────────────

export async function listPublicHolidays(actor: GrantActor, q: { country?: unknown; state?: unknown; year?: unknown }) {
  assertCanManage(actor);
  const cc = countryCode(q.country);
  const rows = await PublicHoliday.find({ country: cc, state: stateCode(q.state), year: yearOf(q.year) }).sort({ date: 1, name: 1 }).lean();
  return rows.map((r) => ({ id: String(r._id), country: r.country, state: r.state, year: r.year, date: r.date, name: r.name, type: r.type, substitute: r.substitute, origin: r.origin }));
}

export async function addPublicHoliday(actor: GrantActor, input: Record<string, unknown>) {
  assertCanManage(actor);
  const date = dayOf(input.date);
  if (!date) throw new ApiError(400, 'Give the date as YYYY-MM-DD');
  const doc = new PublicHoliday({ country: countryCode(input.country), state: stateCode(input.state), year: Number(date.slice(0, 4)), date, name: nameOf(input.name), type: typeOf(input.type), origin: 'manual', updatedBy: actor.id });
  doc.sourceKey = `data:${String(doc._id)}`;
  await doc.save();
  logAudit({ userId: actor.id, action: 'public_holiday.create', resourceType: 'public_holiday', resourceId: String(doc._id), meta: { country: doc.country, state: doc.state, date, name: doc.name } });
  return { id: String(doc._id) };
}

export async function updatePublicHoliday(actor: GrantActor, id: string, input: Record<string, unknown>) {
  assertCanManage(actor);
  const doc = mongoose.isValidObjectId(id) ? await PublicHoliday.findById(id) : null;
  if (!doc) throw new ApiError(404, 'That holiday was not found');
  if (input.date !== undefined) {
    const date = dayOf(input.date);
    if (!date) throw new ApiError(400, 'Give the date as YYYY-MM-DD');
    doc.date = date;
    doc.year = Number(date.slice(0, 4));
  }
  if (input.name !== undefined) doc.name = nameOf(input.name);
  if (input.type !== undefined) doc.type = typeOf(input.type);
  doc.updatedBy = actor.id;
  // The sourceKey stays, so a workspace that imported it keeps recognising it.
  await doc.save();
  logAudit({ userId: actor.id, action: 'public_holiday.update', resourceType: 'public_holiday', resourceId: id, meta: { date: doc.date, name: doc.name } });
  return { id };
}

export async function deletePublicHoliday(actor: GrantActor, id: string) {
  assertCanManage(actor);
  const doc = mongoose.isValidObjectId(id) ? await PublicHoliday.findByIdAndDelete(id).lean() : null;
  if (!doc) throw new ApiError(404, 'That holiday was not found');
  // Holidays workspaces already imported are theirs and stay.
  logAudit({ userId: actor.id, action: 'public_holiday.delete', resourceType: 'public_holiday', resourceId: id, meta: { country: doc.country, state: doc.state, date: doc.date, name: doc.name } });
  return { deleted: true };
}

/** Copy one year of the built-in rules into the list as a starting point. Rows already saved are left as they are. */
export async function fillPublicHolidaysFromRules(country: unknown, state: unknown, year: unknown, actorId?: string) {
  const cc = countryCode(country);
  const sc = stateCode(state);
  const y = yearOf(year);
  const rules = holidaysFromRules(cc, sc || undefined, y);
  const existing = new Set((await PublicHoliday.find({ sourceKey: { $in: rules.map((r) => r.sourceKey) } }).select('sourceKey').lean()).map((r) => r.sourceKey));
  const fresh = rules.filter((r) => !existing.has(r.sourceKey));
  if (fresh.length) {
    await PublicHoliday.insertMany(
      fresh.map((r) => ({
        country: cc,
        // The rules say whose each holiday is: the country's, or the state's own.
        state: r.place === cc ? '' : sc,
        year: y,
        date: r.date,
        name: r.name,
        type: r.type,
        substitute: r.substitute,
        sourceKey: r.sourceKey,
        origin: 'rules',
        updatedBy: actorId ?? null,
      })),
      { ordered: false },
    );
  }
  return { added: fresh.length, kept: rules.length - fresh.length };
}

export async function fillPublicHolidaysFromRulesAs(actor: GrantActor, body: Record<string, unknown>) {
  assertCanManage(actor);
  const out = await fillPublicHolidaysFromRules(body.country, body.state, body.year, actor.id);
  logAudit({ userId: actor.id, action: 'public_holiday.fill_from_rules', resourceType: 'public_holiday', meta: { country: upper(body.country), state: stateCode(body.state), year: Number(body.year), added: out.added } });
  return out;
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** Rows of an uploaded CSV or Excel file: date, name, and optionally type and state. */
async function readFileRows(file: { buffer: Buffer; filename: string }): Promise<Record<string, unknown>[]> {
  const header = (h: unknown) => String(h ?? '').trim().toLowerCase().replace(/[^a-z]+/g, ' ').trim();
  if (/\.csv$/i.test(file.filename)) {
    try {
      return parse(file.buffer.toString('utf8'), { columns: (h: string[]) => h.map(header), skip_empty_lines: true, trim: true, bom: true, relax_column_count: true }) as Record<string, unknown>[];
    } catch {
      throw new ApiError(400, 'The file could not be read as CSV');
    }
  }
  if (!/\.xlsx$/i.test(file.filename)) throw new ApiError(400, 'Upload a .csv or .xlsx file');
  const ExcelJS = await import('exceljs');
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(file.buffer as unknown as ArrayBuffer);
  } catch {
    throw new ApiError(400, 'The file could not be read as an Excel workbook');
  }
  const sheet = wb.worksheets[0];
  if (!sheet) return [];
  const cell = (v: unknown) => (v && typeof v === 'object' && !(v instanceof Date) && 'text' in (v as object) ? (v as { text: unknown }).text : v);
  let cols: string[] = [];
  const out: Record<string, unknown>[] = [];
  sheet.eachRow((row, n) => {
    const values = (row.values as unknown[]).slice(1).map(cell);
    if (n === 1) {
      cols = values.map(header);
      return;
    }
    if (values.every((v) => v === null || v === undefined || v === '')) return;
    out.push(Object.fromEntries(cols.map((c, i) => [c, values[i]])));
  });
  return out;
}

/**
 * Add a file of holidays for one country (and state). A row with the same day and name as a saved one updates its
 * type; the rest are added. Nothing is saved when any line is wrong, so the file can be fixed and uploaded again.
 */
export async function uploadPublicHolidays(actor: GrantActor, file: { buffer: Buffer; filename: string }, body: Record<string, unknown>) {
  assertCanManage(actor);
  const cc = countryCode(body.country);
  const defaultState = stateCode(body.state);
  const records = await readFileRows(file);
  if (!records.length) throw new ApiError(400, 'The file has no rows');
  if (records.length > MAX_UPLOAD_ROWS) throw new ApiError(400, `Upload up to ${MAX_UPLOAD_ROWS} holidays at a time`);
  if (!('date' in records[0]) || !('name' in records[0])) throw new ApiError(400, 'The file needs a header row with at least date and name columns');
  const errors: Array<{ line: number; message: string }> = [];
  const rows: Array<{ state: string; date: string; name: string; type: HolidayType }> = [];
  records.forEach((rec, i) => {
    const line = i + 2;
    try {
      const date = dayOf(rec.date);
      if (!date) throw new ApiError(400, `“${String(rec.date ?? '')}” is not a date (use YYYY-MM-DD)`);
      const state = rec.state !== undefined && rec.state !== null && String(rec.state).trim() !== '' ? stateCode(rec.state) : defaultState;
      rows.push({ state, date, name: nameOf(rec.name), type: typeOf(rec.type ?? rec.optional) });
    } catch (err) {
      errors.push({ line, message: err instanceof Error ? err.message : String(err) });
    }
  });
  if (errors.length) return { added: 0, updated: 0, errors };
  let added = 0;
  let updated = 0;
  for (const r of rows) {
    const same = await PublicHoliday.findOne({ country: cc, state: r.state, date: r.date, name: new RegExp(`^${r.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') });
    if (same) {
      if (same.type !== r.type) {
        same.type = r.type;
        same.updatedBy = actor.id;
        await same.save();
        updated++;
      }
      continue;
    }
    await PublicHoliday.create({ country: cc, state: r.state, year: Number(r.date.slice(0, 4)), date: r.date, name: r.name, type: r.type, origin: 'file', sourceKey: `data:${cc}:${r.state || '-'}:${r.date}:${slug(r.name)}`, updatedBy: actor.id });
    added++;
  }
  logAudit({ userId: actor.id, action: 'public_holiday.upload', resourceType: 'public_holiday', meta: { country: cc, added, updated } });
  return { added, updated, errors };
}
