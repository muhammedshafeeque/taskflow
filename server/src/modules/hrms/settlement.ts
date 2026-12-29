/**
 * Full and final settlement (AUT-182): the sums, kept apart from the database so they can be unit-tested. Every rule
 * is workspace data (see SETTLEMENT_RULE_DEFAULTS); nothing here knows about any one country.
 */

import { roundMoney } from '../../shared/money';

// In the currency's own decimal places (AUT-359); 2 when none is given.
const round2 = (n: number, currency?: string | null) => roundMoney(n, currency);
const DAY = 86_400_000;

export type PayBasis = 'basic' | 'gross';

export type SettlementRules = {
  /** Leave encashment: a day's pay is the monthly basic (or gross) ÷ this many days. */
  encashment: { basis: PayBasis; divisor: number };
  /** Gratuity or service benefit, where it applies: days of pay per completed year, once someone has served long enough. */
  gratuity: {
    enabled: boolean;
    minYears: number;
    daysPerYear: number;
    basis: PayBasis;
    /** A day's pay is the monthly basic (or gross) ÷ this many days. */
    divisor: number;
    /** A part year of at least this many months counts as a whole year (0: only whole years). */
    roundUpMonths: number;
    /** Most it can be, in the payslip currency; empty for no cap. */
    cap: number | null;
  };
};

export const SETTLEMENT_RULE_DEFAULTS: SettlementRules = {
  encashment: { basis: 'basic', divisor: 30 },
  gratuity: { enabled: false, minYears: 5, daysPerYear: 15, basis: 'basic', divisor: 26, roundUpMonths: 6, cap: null },
};

/** Pay for leave days: days × monthly pay ÷ divisor. */
export function encashmentAmount(days: number, monthlyPay: number, divisor: number, currency?: string | null): number {
  if (!(days > 0) || !(monthlyPay > 0) || !(divisor > 0)) return 0;
  return round2((days * monthlyPay) / divisor, currency);
}

/** Whole years and months served from joining to the last day, inclusive of the last day. */
export function serviceLength(joined: Date, lastDay: Date): { years: number; months: number } {
  const a = new Date(joined);
  const b = new Date(new Date(lastDay).getTime() + DAY);
  let months = (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + (b.getUTCMonth() - a.getUTCMonth());
  if (b.getUTCDate() < a.getUTCDate()) months -= 1;
  months = Math.max(0, months);
  return { years: Math.floor(months / 12), months: months % 12 };
}

/** Years that count for gratuity: whole years, plus one when the part year is long enough. */
export function gratuityYears(service: { years: number; months: number }, roundUpMonths: number): number {
  return service.years + (roundUpMonths > 0 && service.months >= roundUpMonths ? 1 : 0);
}

/** Gratuity: days per year × years × monthly pay ÷ divisor, once eligible, within the cap. */
export function gratuityAmount(rule: SettlementRules['gratuity'], service: { years: number; months: number }, monthlyPay: number, currency?: string | null): { years: number; amount: number; eligible: boolean } {
  const years = gratuityYears(service, rule.roundUpMonths);
  const eligible = rule.enabled && service.years + service.months / 12 >= rule.minYears;
  if (!eligible || !(monthlyPay > 0) || !(rule.divisor > 0)) return { years, amount: 0, eligible };
  const amount = round2((rule.daysPerYear * years * monthlyPay) / rule.divisor, currency);
  return { years, amount: rule.cap != null && rule.cap >= 0 ? Math.min(amount, rule.cap) : amount, eligible };
}

export type SettlementLine = { key: string; name: string; amount: number; kind: 'earning' | 'deduction'; source: string; sourceId?: string | null; waived?: boolean; waiveReason?: string };

/** Totals of what is counted: waived lines are shown but not added. A negative net is what the person owes. */
export function settlementTotals(lines: SettlementLine[], currency?: string | null) {
  const counted = lines.filter((l) => !l.waived);
  const earnings = round2(counted.filter((l) => l.kind === 'earning').reduce((t, l) => t + l.amount, 0), currency);
  const deductions = round2(counted.filter((l) => l.kind === 'deduction').reduce((t, l) => t + l.amount, 0), currency);
  return { earnings, deductions, net: round2(earnings - deductions, currency) };
}
