/**
 * Statutory deductions and contributions (AUT-59): the maths, kept free of the database so it can be tested
 * directly. Rules are HR's (see hrmsStatutoryRule.model); nothing here knows about any one country.
 */
import crypto from 'crypto';
import type { IHrmsStatutoryRule, StatutoryRounding, StatutorySlab } from './models/hrmsStatutoryRule.model';

export type Rule = Pick<
  IHrmsStatutoryRule,
  | '_id'
  | 'code'
  | 'name'
  | 'active'
  | 'basis'
  | 'components'
  | 'calc'
  | 'employeeRate'
  | 'employerRate'
  | 'employeeAmount'
  | 'employerAmount'
  | 'slabs'
  | 'wageCap'
  | 'applyUpTo'
  | 'locations'
  | 'exemptEmployeeIds'
  | 'rounding'
  | 'currency'
>;

export interface StatutoryLine {
  ruleId: unknown;
  code: string;
  name: string;
  /** The wage it was worked out on (after the cap). */
  base: number;
  employee: number;
  employer: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export function roundBy(n: number, how: StatutoryRounding | undefined): number {
  if (how === 'up') return Math.ceil(n - 1e-9);
  if (how === 'down') return Math.floor(n + 1e-9);
  if (how === 'none') return round2(n);
  return Math.round(n);
}

/** Which earnings lines count, for one rule. `salaryLines` is how many leading lines come from salary components. */
export function wageFor(rule: Pick<Rule, 'basis' | 'components'>, earnings: Array<{ name: string; amount: number }>, salaryLines: number): number {
  const norm = (s: string) => s.trim().toLowerCase();
  const sum = (lines: Array<{ amount: number }>) => round2(lines.reduce((s, l) => s + (l.amount || 0), 0));
  if (rule.basis === 'gross') return sum(earnings);
  if (rule.basis === 'salary') return sum(earnings.slice(0, salaryLines));
  if (rule.basis === 'components') {
    const wanted = new Set((rule.components ?? []).map(norm));
    return sum(earnings.filter((e) => wanted.has(norm(e.name))));
  }
  return sum(earnings.slice(0, salaryLines).filter((e) => norm(e.name) === 'basic'));
}

const inSlab = (s: StatutorySlab, wage: number) => wage >= s.from && (s.to === null || s.to === undefined || wage <= s.to);

/** Yearly progressive bands: each band's rate on the part of the yearly wage inside it. */
export function progressiveTax(annual: number, slabs: StatutorySlab[]): number {
  return [...slabs]
    .sort((a, b) => a.from - b.from)
    .reduce((tax, s) => {
      const top = s.to === null || s.to === undefined ? annual : Math.min(annual, s.to);
      const portion = Math.max(0, top - s.from);
      return tax + (portion * (s.employeeRate ?? 0)) / 100;
    }, 0);
}

/** The employee and employer amounts for one wage, or null when the rule doesn't apply to that wage. */
export function amountsFor(rule: Rule, wage: number): { base: number; employee: number; employer: number } | null {
  if (rule.applyUpTo !== null && rule.applyUpTo !== undefined && wage > rule.applyUpTo) return null;
  const base = rule.wageCap !== null && rule.wageCap !== undefined ? Math.min(wage, rule.wageCap) : wage;
  let employee = 0;
  let employer = 0;
  if (rule.calc === 'percent') {
    employee = (base * (rule.employeeRate ?? 0)) / 100;
    employer = (base * (rule.employerRate ?? 0)) / 100;
  } else if (rule.calc === 'fixed') {
    if (base <= 0) return null;
    employee = rule.employeeAmount ?? 0;
    employer = rule.employerAmount ?? 0;
  } else if (rule.calc === 'slab') {
    const slab = (rule.slabs ?? []).find((s) => inSlab(s, base));
    if (!slab) return null;
    employee = (slab.employeeAmount ?? 0) + (base * (slab.employeeRate ?? 0)) / 100;
    employer = (slab.employerAmount ?? 0) + (base * (slab.employerRate ?? 0)) / 100;
  } else {
    employee = progressiveTax(base * 12, rule.slabs ?? []) / 12;
  }
  return { base: round2(base), employee: roundBy(employee, rule.rounding), employer: roundBy(employer, rule.rounding) };
}

/** Whether a rule covers this employee: active, their location, their currency, not exempt. */
export function appliesTo(rule: Rule, e: { _id: unknown; location?: string | null; currency?: string | null }): boolean {
  if (!rule.active) return false;
  if (rule.currency && rule.currency.toUpperCase() !== String(e.currency ?? '').toUpperCase()) return false;
  if ((rule.exemptEmployeeIds ?? []).some((id) => String(id) === String(e._id))) return false;
  const locations = (rule.locations ?? []).map((l) => l.trim().toLowerCase()).filter(Boolean);
  return !locations.length || locations.includes(String(e.location ?? '').trim().toLowerCase());
}

/** Every rule's lines for one payslip. Lines that come to nothing on both sides are left out. */
export function statutoryLines(
  rules: Rule[],
  e: { _id: unknown; location?: string | null; currency?: string | null },
  earnings: Array<{ name: string; amount: number }>,
  salaryLines: number
): StatutoryLine[] {
  const out: StatutoryLine[] = [];
  for (const rule of rules) {
    if (!appliesTo(rule, e)) continue;
    const a = amountsFor(rule, wageFor(rule, earnings, salaryLines));
    if (!a || (!a.employee && !a.employer)) continue;
    out.push({ ruleId: rule._id, code: rule.code, name: rule.name, ...a });
  }
  return out;
}

/** A fingerprint of the rules a draft was worked out with, to tell when they changed since. */
export function rulesFingerprint(rules: Array<Rule & { updatedAt?: Date }>): string {
  const key = rules
    .map((r) => `${r._id}:${r.updatedAt ? new Date(r.updatedAt).getTime() : ''}:${r.active}`)
    .sort()
    .join('|');
  return crypto.createHash('sha1').update(key).digest('hex');
}
