/**
 * Personal details people keep up to date themselves in Me (AUT-184): the pure rules, with no database.
 *
 * Each section has a mode the workspace sets in HR settings: `direct` (saved at once), `approval` (waits for HR) or
 * `hr_only` (only HR changes it). A bank account never saves at once: it needs proof and an approval.
 */
import { ApiError } from '../../utils/ApiError';

export const DETAIL_SECTIONS = ['phone', 'personalEmail', 'emergencyContact', 'address', 'maritalStatus', 'legalName', 'idNumbers', 'bank'] as const;
export type DetailSection = (typeof DETAIL_SECTIONS)[number];
export type DetailMode = 'direct' | 'approval' | 'hr_only';
export type DetailPolicy = Record<DetailSection, DetailMode>;

export const DETAIL_POLICY_DEFAULTS: DetailPolicy = {
  phone: 'direct',
  personalEmail: 'direct',
  emergencyContact: 'direct',
  address: 'approval',
  maritalStatus: 'approval',
  legalName: 'approval',
  idNumbers: 'approval',
  bank: 'approval',
};

export const SECTION_LABELS: Record<DetailSection, string> = {
  phone: 'Phone',
  personalEmail: 'Personal email',
  emergencyContact: 'Emergency contact',
  address: 'Address',
  maritalStatus: 'Marital status',
  legalName: 'Legal name',
  idNumbers: 'ID numbers',
  bank: 'Bank account',
};

export const MARITAL_STATUSES = ['single', 'married', 'divorced', 'widowed', 'separated', 'other'] as const;

/** The workspace's modes, with defaults filled in. A bank account can only be approval or HR only. */
export function cleanDetailPolicy(input: unknown, base: Partial<DetailPolicy> = {}): DetailPolicy {
  const src = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const out = { ...DETAIL_POLICY_DEFAULTS, ...base } as DetailPolicy;
  for (const s of DETAIL_SECTIONS) {
    const v = src[s];
    if (v === undefined) continue;
    if (v !== 'direct' && v !== 'approval' && v !== 'hr_only') throw new ApiError(400, `${SECTION_LABELS[s]}: choose direct, approval or HR only`);
    if (s === 'bank' && v === 'direct') throw new ApiError(400, 'A bank account change always needs HR approval');
    out[s] = v;
  }
  return out;
}

const text = (v: unknown, max: number) => String(v ?? '').trim().slice(0, max);
const PHONE = /^\+?[0-9 ()-]{6,20}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type Address = { line1: string; line2: string; city: string; state: string; postalCode: string; country: string };
export type EmergencyContact = { name: string; relationship: string; phone: string };
export type IdNumber = { type: string; number: string };

/** Checks and tidies the new value for one section (not the bank account, which has its own rules). */
export function cleanDetailValue(section: Exclude<DetailSection, 'bank'>, input: unknown): unknown {
  switch (section) {
    case 'phone': {
      const p = text(input, 30);
      if (p && !PHONE.test(p)) throw new ApiError(400, 'A phone number is 6 to 20 digits, with an optional + at the start');
      return p;
    }
    case 'personalEmail': {
      const e = text(input, 200).toLowerCase();
      if (e && !EMAIL.test(e)) throw new ApiError(400, 'That email address is not valid');
      return e;
    }
    case 'legalName': {
      const n = text(input, 150);
      if (!n) throw new ApiError(400, 'Give your full legal name');
      return n;
    }
    case 'maritalStatus': {
      const m = text(input, 20);
      if (m && !(MARITAL_STATUSES as readonly string[]).includes(m)) throw new ApiError(400, `Marital status is one of: ${MARITAL_STATUSES.join(', ')}`);
      return m;
    }
    case 'emergencyContact': {
      const o = (input ?? {}) as Record<string, unknown>;
      const c: EmergencyContact = { name: text(o.name, 120), relationship: text(o.relationship, 60), phone: text(o.phone, 30) };
      if (!c.name || !c.phone) throw new ApiError(400, 'An emergency contact needs a name and a phone number');
      if (!PHONE.test(c.phone)) throw new ApiError(400, "The emergency contact's phone is 6 to 20 digits, with an optional + at the start");
      return c;
    }
    case 'address': {
      const o = (input ?? {}) as Record<string, unknown>;
      const a: Address = { line1: text(o.line1, 200), line2: text(o.line2, 200), city: text(o.city, 100), state: text(o.state, 100), postalCode: text(o.postalCode, 20), country: text(o.country, 100) };
      if (!a.line1 || !a.city || !a.country) throw new ApiError(400, 'An address needs the first line, the city and the country');
      return a;
    }
    case 'idNumbers': {
      if (!Array.isArray(input)) throw new ApiError(400, 'Give the ID numbers as a list');
      const list: IdNumber[] = [];
      for (const raw of input.slice(0, 10)) {
        const o = (raw ?? {}) as Record<string, unknown>;
        const type = text(o.type, 60);
        const number = String(o.number ?? '').replace(/\s/g, '').slice(0, 40);
        if (!type || !number) throw new ApiError(400, 'Each ID needs a type (like PAN or passport) and its number');
        if (!/^[A-Za-z0-9/-]{3,40}$/.test(number)) throw new ApiError(400, `The ${type} number can have letters, digits, / and -`);
        if (list.some((x) => x.type.toLowerCase() === type.toLowerCase())) throw new ApiError(400, `${type} is listed twice`);
        list.push({ type, number });
      }
      return list;
    }
  }
}

export const maskTail = (s: string) => (s ? `••••${s.slice(-4)}` : '');

/** One line for history and lists. ID and account numbers show only their last four characters. */
export function describeDetail(section: DetailSection, value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  switch (section) {
    case 'emergencyContact': {
      const c = value as EmergencyContact;
      return [c.name, c.relationship && `(${c.relationship})`, c.phone].filter(Boolean).join(' ');
    }
    case 'address': {
      const a = value as Address;
      return [a.line1, a.line2, a.city, a.state, a.postalCode, a.country].filter(Boolean).join(', ');
    }
    case 'idNumbers': {
      const list = value as Array<{ type: string; number?: string; last4?: string }>;
      return list.length ? list.map((x) => `${x.type} ${maskTail(x.number ?? x.last4 ?? '')}`).join(', ') : '—';
    }
    case 'bank': {
      const b = value as { accountName?: string; accountNumber?: string; last4?: string; bankName?: string; routingCode?: string };
      return [b.accountName, maskTail(b.accountNumber ?? b.last4 ?? ''), b.bankName, b.routingCode].filter(Boolean).join(' · ');
    }
    default:
      return String(value);
  }
}

/**
 * Whether a bank change lands close to payroll: a run for the month is being prepared or waits to be paid, or the
 * month ends within `days` days. Those are the changes a fraudster times, so HR sees a flag.
 */
export function nearPayroll(today: Date, days: number, openRun: { period: string; status: string } | null): string | null {
  if (openRun) return `Payroll for ${openRun.period} is ${openRun.status === 'draft' ? 'being prepared' : 'finalized and not yet paid'}`;
  if (days <= 0) return null;
  const end = Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 0);
  const left = Math.round((end - Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate())) / 86_400_000);
  return left <= days ? `Asked ${left === 0 ? 'on the last day' : `${left} day${left === 1 ? '' : 's'} before the end`} of the month, close to payroll` : null;
}
