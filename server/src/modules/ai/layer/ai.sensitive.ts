/**
 * What is never sent to an AI provider (AUT-111). The one list of sensitive fields for every AI feature:
 * - `Redactor.strip` takes sensitive fields out of records. They are gone for good.
 * - `Redactor.mask` replaces private details inside text with a stand-in such as [email-1]. `restore` puts them
 *   back in what the AI wrote, so the person still reads the real value while the provider never had it.
 */
export const SENSITIVE_KINDS = {
  pay: 'Pay',
  bank: 'Bank details',
  id: 'ID numbers',
  health: 'Health and leave reasons',
  grievance: 'Warnings and grievances',
  contact: 'Private contact details',
  custom: 'Fields your workspace added',
} as const;
export type SensitiveKind = keyof typeof SENSITIVE_KINDS;
export type MaskedCounts = Partial<Record<SensitiveKind, number>>;

/** Field names in lower case with _ between words: hourlyCostRate is hourly_cost_rate. */
const FIELDS: Array<{ kind: SensitiveKind; name: RegExp }> = [
  { kind: 'pay', name: /(^|_)(salary|salaries|payroll|payslips?|ctc|wages?|net_pay|gross_pay|take_home|compensation|pay_history|pay_changes?|stipend|lop_days)(_|$)/ },
  { kind: 'pay', name: /(^|_)(cost_rate|hourly_rate|hourly_cost)$|^(expected_salary|statutory|employer_contributions|total_deductions)$/ },
  { kind: 'bank', name: /(^|_)(iban|ifsc|account_number|routing_code|routing_number|sort_code|swift|bic|bank_details?|card_number|upi_id)(_|$)/ },
  { kind: 'id', name: /(^|_)(passport|aadhaar|aadhar|ssn|social_security|national_id|pan_number|driving_licen[cs]e|visa_number)(_|$)|^pan$/ },
  { kind: 'health', name: /(^|_)(medical|diagnosis|blood_group|disability|illness|leave_reason|leave_type)(_|$)/ },
  { kind: 'grievance', name: /(^|_)(grievances?|disciplinary|warning_letter)(_|$)/ },
  { kind: 'contact', name: /(^|_)(emergency_contacts?|personal_email|home_address|date_of_birth|dob|birthday)(_|$)/ },
];

/** Ordinary field names that are sensitive in one place: below this key, or at this address. */
const PLACES: Array<{ kind: SensitiveKind; under?: string; path?: RegExp; name: RegExp }> = [
  { kind: 'health', under: 'leave', path: /^\/(hrms|me(\/hr)?)\/leave/, name: /^(type|reason|note|notes|comment|decision_note)$/ },
  { kind: 'pay', path: /\/overtime/, name: /^(amount|rate|hourly)$/ },
  { kind: 'pay', path: /\/(commissions?)/, name: /(^|_)(amount|total|totals|rate|paid|value)$/ },
  { kind: 'id', path: /^\/(hrms|me)\/(.*\/)?documents/, name: /^number$/ },
  { kind: 'contact', path: /^\/(hrms|employee-360)\//, name: /^(address|notes)$/ },
];

/** Whole parts of Atrium that are left out, whatever the fields are called. */
const CLOSED: Array<{ kind: SensitiveKind; path: RegExp }> = [
  { kind: 'pay', path: /^\/hrms\/payroll(\/|$)/ },
  { kind: 'pay', path: /\/(payslips?|pay-history|pay-changes)(\/|$)/ },
  { kind: 'bank', path: /\/bank-(details|files?|formats)(\/|$)/ },
  { kind: 'grievance', path: /^\/(hrms|me)\/(.*\/)?(cases|grievances)(\/|$)/ },
  // Alerts describe pay changes and the people under suspicion in plain text.
  { kind: 'grievance', path: /^\/guard(\/|$)/ },
];

/** With a person beside it, a cost gives away what they are paid. */
const PERSON = new Set(['user_id', 'employee_id', 'person', 'employee']);
const PERSON_COST = /^(labou?r_cost|cost)$/;

export const words = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/([A-Z])([A-Z][a-z])/g, '$1_$2').replace(/[\s-]+/g, '_').toLowerCase();

const luhn = (digits: string) => [...digits].reverse().reduce((sum, d, i) => sum + (i % 2 ? [0, 2, 4, 6, 8, 1, 3, 5, 7, 9][Number(d)] : Number(d)), 0) % 10 === 0;
const digitsOf = (s: string) => s.replace(/\D/g, '');

const AMOUNT = String.raw`(?:[A-Z]{3}\s?|Rs\.?\s?|[$€£₹]\s?)?\d(?:[\d,.]*\d)?(?:\s?(?:k|lakhs?|lpa|crores?|million|m)\b)?(?![\d,.]*\d|-\d\d-)`;
const PAY_WORDS = String.raw`(?:salary|salaries|ctc|net[ _]?pay|gross[ _]?pay|take[- ]home|wages?|hourly (?:cost )?rate|stipend|bonus|pay (?:rise|raise|cut|package))`;

/** Private details inside text. Amounts come first, so they never match inside a stand-in. `pick` says which part of a match is the detail, or null to leave it. */
const PATTERNS: Array<{ kind: SensitiveKind; tag: string; re: RegExp; pick: (m: RegExpMatchArray) => string | null }> = [
  { kind: 'pay', tag: 'amount', re: new RegExp(String.raw`\b${PAY_WORDS}\b[^\n\d]{0,40}?(${AMOUNT}(?:\s*(?:to|-|–|→|->)\s*${AMOUNT})?)`, 'gi'), pick: (m) => m[1] },
  { kind: 'pay', tag: 'amount', re: new RegExp(String.raw`(?<![\w.,-])(${AMOUNT})\s(?:[a-z/]+\s){0,2}${PAY_WORDS}\b`, 'gi'), pick: (m) => m[1] },
  { kind: 'contact', tag: 'email', re: /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, pick: (m) => m[0] },
  { kind: 'bank', tag: 'iban', re: /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?\b/g, pick: (m) => (digitsOf(m[0]).length >= 8 ? m[0] : null) },
  { kind: 'bank', tag: 'bank-code', re: /\b[A-Z]{4}0[A-Z0-9]{6}\b/g, pick: (m) => m[0] },
  { kind: 'bank', tag: 'account', re: /\b(?:a\/c|acct|account|iban|routing|sort code)(?:\s*(?:number|no\.?|#|code))?["':\s#]{1,4}(\d[\d -]{4,24}\d)/gi, pick: (m) => m[1] },
  { kind: 'bank', tag: 'card', re: /(?<![\w-])\d(?:[ -]?\d){12,18}(?![\w-])/g, pick: (m) => (luhn(digitsOf(m[0])) ? m[0] : null) },
  { kind: 'id', tag: 'id', re: /\b(?:[2-9]\d{3}[ -]\d{4}[ -]\d{4}|[A-Z]{5}\d{4}[A-Z]|\d{3}-\d{2}-\d{4})\b/g, pick: (m) => m[0] },
  { kind: 'id', tag: 'id', re: /\bpassport(?:\s*(?:number|no\.?|#))?["':\s#]{1,4}([A-Z0-9]{6,12})\b/gi, pick: (m) => (/\d/.test(m[1]) ? m[1] : null) },
  {
    kind: 'contact', tag: 'phone', re: /(?<![\w.-])(?<!":\s?)\+?\(?\d[\d ().-]{7,18}\d(?![\w-])/g,
    pick: (m) => {
      const n = digitsOf(m[0]).length;
      return n >= 9 && n <= 15 && !/^\d{4}-\d{2}-\d{2}/.test(m[0]) && !/\d\.\d{1,2}$/.test(m[0]) ? m[0] : null;
    },
  },
];

const gone = (kind: SensitiveKind) => `[not shared with AI: ${SENSITIVE_KINDS[kind].toLowerCase()}]`;

/** The kind of a part of Atrium that is closed to AI, or null. */
export const closedPath = (path: string): SensitiveKind | null => CLOSED.find((c) => c.path.test(path.split('?')[0]))?.kind ?? null;

/** One per request or conversation, so that one value keeps one stand-in. */
export class Redactor {
  readonly counts: MaskedCounts = {};
  private readonly real = new Map<string, string>();
  private readonly standIns = new Map<string, string>();
  private readonly next = new Map<string, number>();
  private readonly extra: Set<string>;

  constructor(extraFields: string[] = []) {
    this.extra = new Set(extraFields.map(words));
  }

  private count(kind: SensitiveKind) {
    this.counts[kind] = (this.counts[kind] ?? 0) + 1;
  }

  /** Whether a field is sensitive; `field` may be dotted, as in a query. */
  kindOf(field: string, path = '', under = '', withPerson = false): SensitiveKind | null {
    const parts = field.split('.').map(words);
    for (const [i, name] of parts.entries()) {
      const above = i ? parts[i - 1] : under;
      if (this.extra.has(name)) return 'custom';
      const hit = FIELDS.find((f) => f.name.test(name)) ?? PLACES.find((p) => p.name.test(name) && ((p.under && p.under === above) || p.path?.test(path)));
      if (hit) return hit.kind;
      if (withPerson && PERSON_COST.test(name)) return 'pay';
    }
    return null;
  }

  /** A copy of JSON data without its sensitive fields. `path` is the address it came from. */
  strip<T>(data: T, path = ''): T {
    const walk = (value: unknown, under: string): unknown => {
      if (Array.isArray(value)) return value.map((v) => walk(v, under));
      if (!value || typeof value !== 'object') return value;
      const entries = Object.entries(value as Record<string, unknown>);
      const withPerson = entries.some(([k, v]) => v != null && PERSON.has(words(k)));
      return Object.fromEntries(
        entries.map(([key, v]) => {
          const kind = v === null || v === undefined || v === '' ? null : this.kindOf(key, path, under, withPerson);
          if (!kind) return [key, walk(v, words(key))];
          this.count(kind);
          return [key, gone(kind)];
        })
      );
    };
    return walk(data, '') as T;
  }

  /** The text with private details replaced by stand-ins. */
  mask(text: string): string {
    let out = text;
    for (const p of PATTERNS) {
      out = out.replace(p.re, (...args) => {
        const groups = args.slice(0, args.findIndex((a, i) => i > 0 && typeof a === 'number')) as unknown as RegExpMatchArray;
        const found = p.pick(groups)?.trim();
        if (!found) return groups[0];
        return groups[0].replace(found, this.standIn(p.kind, p.tag, found));
      });
    }
    return out;
  }

  /**
   * A stand-in for a value the person may read but the provider may not, such as their own pay (AUT-116). The AI
   * writes the stand-in; `restore` shows the person the real value.
   */
  hide(kind: SensitiveKind, tag: string, value: string): string {
    return this.standIn(kind, tag, value);
  }

  private standIn(kind: SensitiveKind, tag: string, value: string): string {
    const known = this.standIns.get(value);
    if (known) return known;
    const n = (this.next.get(tag) ?? 0) + 1;
    this.next.set(tag, n);
    const made = `[${tag}-${n}]`;
    this.standIns.set(value, made);
    this.real.set(made, value);
    this.count(kind);
    return made;
  }

  /** Puts the real values back, in text or anywhere inside data. */
  restore<T>(value: T): T {
    if (!this.real.size) return value;
    if (typeof value === 'string') return value.replace(/\[[a-z-]+-\d+\]/g, (s) => this.real.get(s) ?? s) as T;
    if (Array.isArray(value)) return value.map((v) => this.restore(v)) as T;
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, this.restore(v)])) as T;
    return value;
  }
}

/** Told to the AI whenever stand-ins may occur. */
export const STAND_IN_NOTE = 'Private details are replaced by stand-ins such as [email-1], [phone-1] or [amount-1]. Write a stand-in exactly as it is when you need it, and never guess what it stands for.';
