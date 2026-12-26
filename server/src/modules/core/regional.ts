/**
 * AUT-195: how dates and numbers are written, the first day of the week and the language. The workspace sets the
 * defaults; each person can choose their own.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { logAudit } from '../auditLogs/logAudit';
import { User } from '../auth/user.model';
import { CoreCompanySettings } from './models/coreCompanySettings.model';

export const DATE_FORMATS = ['DD/MM/YYYY', 'MM/DD/YYYY', 'YYYY-MM-DD', 'DD.MM.YYYY', 'D MMM YYYY'] as const;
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
  const company = orgId && mongoose.Types.ObjectId.isValid(orgId) ? await CoreCompanySettings.findOne({ taskflowOrganizationId: orgId }).select('regional').lean() : null;
  const user = userId && mongoose.Types.ObjectId.isValid(userId) ? await User.findById(userId).select('regional').lean() : null;
  const workspace = { ...REGIONAL_DEFAULTS, ...only((company as { regional?: Partial4 } | null)?.regional) };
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
