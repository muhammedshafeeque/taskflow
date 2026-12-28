/**
 * AUT-195: how dates and numbers are written, the first day of the week and the language. The workspace sets the
 * defaults; each person can choose their own.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { logAudit } from '../auditLogs/logAudit';
import { User } from '../auth/user.model';
import { CoreCompanySettings } from './models/coreCompanySettings.model';

export const DATE_FORMATS = ['DD/MM/YYYY', 'MM/DD/YYYY', 'YYYY-MM-DD', 'DD-MMM-YYYY', 'DD.MM.YYYY', 'D MMM YYYY'] as const;
export const REGIONAL_KEYS = ['dateFormat', 'numberFormat', 'weekStart', 'language'] as const;

/**
 * AUT-214: the date format a workspace starts with when it has not chosen one, from its country. Most of the world
 * writes day first; the United States and a few others write month first; East Asia and a few others write year first.
 */
const MONTH_FIRST = ['us', 'usa', 'united states', 'united states of america', 'ph', 'philippines', 'fm', 'micronesia', 'bz', 'belize', 'pw', 'palau'];
const YEAR_FIRST = ['cn', 'china', 'jp', 'japan', 'kr', 'south korea', 'korea', 'tw', 'taiwan', 'hu', 'hungary', 'lt', 'lithuania', 'mn', 'mongolia', 'se', 'sweden'];
export function defaultDateFormatFor(country: string | null | undefined): string {
  const c = String(country ?? '').trim().toLowerCase();
  if (MONTH_FIRST.includes(c)) return 'MM/DD/YYYY';
  if (YEAR_FIRST.includes(c)) return 'YYYY-MM-DD';
  return 'DD/MM/YYYY';
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * A calendar day written in a date format, for documents and emails the server makes (AUT-214). Read in UTC, because
 * calendar days are stored at 00:00 UTC.
 */
export function formatDateAs(input: Date | string | null | undefined, format: string = 'DD/MM/YYYY'): string {
  if (input == null || input === '') return '';
  const d = new Date(input);
  if (Number.isNaN(d.getTime())) return '';
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const y = d.getUTCFullYear();
  switch (format) {
    case 'MM/DD/YYYY':
      return `${mm}/${dd}/${y}`;
    case 'YYYY-MM-DD':
      return `${y}-${mm}-${dd}`;
    case 'DD-MMM-YYYY':
      return `${dd}-${MONTHS[d.getUTCMonth()]}-${y}`;
    case 'DD.MM.YYYY':
      return `${dd}.${mm}.${y}`;
    case 'D MMM YYYY':
      return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${y}`;
    default:
      return `${dd}/${mm}/${y}`;
  }
}
/**
 * A number written in one of the number formats (AUT-251), done by hand so it doesn't depend on the server's locale
 * data: groups of three (or the Indian 3-2-2 grouping), with the format's own separators.
 */
export function formatNumberAs(n: number, format: string = '1,234,567.89', decimals = 2): string {
  const value = Number.isFinite(n) ? n : 0;
  const [intPart, frac = ''] = Math.abs(value).toFixed(decimals).split('.');
  const seps: Record<string, [string, string]> = {
    '1,234,567.89': [',', '.'],
    '12,34,567.89': [',', '.'],
    '1.234.567,89': ['.', ','],
    '1 234 567,89': [' ', ','],
    "1'234'567.89": ["'", '.'],
  };
  const [group, dot] = seps[format] ?? seps['1,234,567.89'];
  let grouped: string;
  if (format === '12,34,567.89' && intPart.length > 3) {
    const last3 = intPart.slice(-3);
    const rest = intPart.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, group);
    grouped = `${rest}${group}${last3}`;
  } else grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, group);
  return `${value < 0 && Number(value.toFixed(decimals)) !== 0 ? '-' : ''}${grouped}${decimals ? `${dot}${frac}` : ''}`;
}

/** The date and number format the workspace writes on its documents (AUT-251). */
export async function workspaceDocumentFormat(orgId: string | mongoose.Types.ObjectId | null | undefined): Promise<{ dateFormat: string; numberFormat: string }> {
  const w = (await regionalFor(orgId ? String(orgId) : undefined, undefined)).workspace;
  return { dateFormat: w.dateFormat, numberFormat: w.numberFormat };
}

/** Named by how one million and a quarter looks. */
export const NUMBER_FORMATS = ['1,234,567.89', '12,34,567.89', '1.234.567,89', '1 234 567,89', "1'234'567.89"] as const;
export const LANGUAGES = ['en', 'en-IN', 'en-GB', 'en-US', 'ml', 'hi', 'ar', 'fr', 'de', 'es'] as const;

export type Regional = { dateFormat: string; numberFormat: string; weekStart: number; language: string };
export const REGIONAL_DEFAULTS: Regional = { dateFormat: 'DD/MM/YYYY', numberFormat: '1,234,567.89', weekStart: 1, language: 'en' };

/** Only the fields sent, checked against the lists; `null` clears a person's own choice. */
export function cleanRegional(input: Record<string, unknown>, allowClear = false): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const pick = (key: keyof Regional, list: readonly (string | number)[], label: string) => {
    const v = input[key];
    if (v === undefined) return;
    if ((v === null || v === '') && allowClear) {
      out[key] = null;
      return;
    }
    const value = key === 'weekStart' ? Number(v) : String(v);
    if (!list.includes(value as never)) throw new ApiError(400, `${label} must be one of: ${list.join(', ')}`);
    out[key] = value;
  };
  pick('dateFormat', DATE_FORMATS, 'Date format');
  pick('numberFormat', NUMBER_FORMATS, 'Number format');
  pick('weekStart', [0, 1, 6], 'First day of the week (0 Sunday, 1 Monday, 6 Saturday)');
  pick('language', LANGUAGES, 'Language');
  return out;
}

type Partial4 = Partial<Record<keyof Regional, unknown>>;
const only = (o: Partial4 | null | undefined): Partial<Regional> =>
  Object.fromEntries(Object.entries(o ?? {}).filter(([k, v]) => k in REGIONAL_DEFAULTS && v !== null && v !== undefined && v !== '')) as Partial<Regional>;

/** The workspace's defaults, a person's own choices, and what applies to them. */
export async function regionalFor(orgId: string | undefined, userId: string | undefined) {
  const company = orgId && mongoose.Types.ObjectId.isValid(orgId) ? await CoreCompanySettings.findOne({ taskflowOrganizationId: orgId }).select('regional country').lean() : null;
  const user = userId && mongoose.Types.ObjectId.isValid(userId) ? await User.findById(userId).select('regional').lean() : null;
  // A workspace that never chose a date format gets the one usual in its country (AUT-214).
  const fromCountry = { ...REGIONAL_DEFAULTS, dateFormat: defaultDateFormatFor((company as { country?: string } | null)?.country) };
  const workspace = { ...fromCountry, ...only((company as { regional?: Partial4 } | null)?.regional) };
  const mine = only((user as { regional?: Partial4 } | null)?.regional);
  return {
    workspace,
    mine,
    effective: { ...workspace, ...mine },
    options: { dateFormats: [...DATE_FORMATS], numberFormats: [...NUMBER_FORMATS], languages: [...LANGUAGES], weekStarts: [0, 1, 6] },
  };
}

export async function setWorkspaceRegional(orgId: string, input: Record<string, unknown>, userId: string) {
  const set = cleanRegional(input);
  const before = (await regionalFor(orgId, undefined)).workspace;
  const $set = Object.fromEntries(Object.entries(set).map(([k, v]) => [`regional.${k}`, v]));
  if (Object.keys($set).length) await CoreCompanySettings.updateOne({ taskflowOrganizationId: orgId }, { $set });
  logAudit({ userId, action: 'core.company.update', resourceType: 'company', resourceId: orgId, meta: { workspaceId: orgId, changed: Object.keys(set).map((k) => `regional.${k}`), before, after: set } });
  return regionalFor(orgId, userId);
}

export async function setMyRegional(orgId: string | undefined, userId: string, input: Record<string, unknown>) {
  const set = cleanRegional(input, true);
  const $set: Record<string, unknown> = {};
  const $unset: Record<string, 1> = {};
  for (const [k, v] of Object.entries(set)) {
    if (v === null) $unset[`regional.${k}`] = 1;
    else $set[`regional.${k}`] = v;
  }
  if (Object.keys($set).length || Object.keys($unset).length) {
    await User.updateOne({ _id: userId }, { ...(Object.keys($set).length ? { $set } : {}), ...(Object.keys($unset).length ? { $unset } : {}) });
  }
  return regionalFor(orgId, userId);
}

/** The date format the workspace writes on its documents and emails: its own choice, else its country's (AUT-214). */
export async function workspaceDateFormat(orgId: string | mongoose.Types.ObjectId | null | undefined): Promise<string> {
  return (await regionalFor(orgId ? String(orgId) : undefined, undefined)).workspace.dateFormat;
}
