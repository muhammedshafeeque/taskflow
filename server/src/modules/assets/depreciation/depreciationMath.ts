/**
 * Depreciation arithmetic (AUT-212), free of the database so it can be tested on its own.
 *
 * - Straight-line: (cost − salvage) ÷ useful life, each month.
 * - Declining balance: book value × yearly rate ÷ 12, each month; the yearly rate defaults to double the straight-line
 *   rate (2 ÷ life in years). In the last month of its life an asset drops to its salvage value.
 * Either way an asset is never written down below its salvage value. A full month is charged for the month an asset is
 * capitalised in.
 */
import { roundMoney } from '../../../shared/money';
export const DEPRECIATION_METHODS = ['straight_line', 'declining_balance'] as const;
export type DepreciationMethod = (typeof DEPRECIATION_METHODS)[number];

export interface ClassRule {
  method: DepreciationMethod;
  usefulLifeMonths: number;
  /** Percent of cost left at the end of its life. */
  salvagePercent: number;
  /** Declining balance only: percent a year; empty means double the straight-line rate. */
  decliningRatePercent?: number | null;
}

// In the asset's currency's own decimal places (AUT-359); 2 when none is given.
const round2 = (n: number, currency?: string | null) => roundMoney(n, currency);

/** "YYYY-MM" of a date (UTC). */
export const monthOf = (d: Date) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
/** Whole months from a to b ("YYYY-MM"), b − a. */
export function monthsBetween(a: string, b: string): number {
  const [ya, ma] = a.split('-').map(Number);
  const [yb, mb] = b.split('-').map(Number);
  return (yb - ya) * 12 + (mb - ma);
}
export function addMonths(period: string, n: number): string {
  const [y, m] = period.split('-').map(Number);
  const t = y * 12 + (m - 1) + n;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`;
}
export const isPeriod = (p: unknown): p is string => typeof p === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(p);
/** The last moment of a period, for dating its journal. */
export const periodEnd = (p: string) => {
  const [y, m] = p.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0, 12));
};

export const salvageOf = (cost: number, rule: ClassRule, currency?: string | null) => round2((cost * Math.max(0, Math.min(100, rule.salvagePercent))) / 100, currency);

/** One month's charge, given the book value at the start of the month and how many months were already charged. */
export function monthCharge(cost: number, rule: ClassRule, accumulated: number, monthsCharged: number, currency?: string | null): number {
  const salvage = salvageOf(cost, rule, currency);
  const left = round2(cost - accumulated - salvage, currency);
  if (left <= 0 || rule.usefulLifeMonths <= 0) return 0;
  if (monthsCharged >= rule.usefulLifeMonths - 1) return left; // last month of its life: down to salvage
  let charge: number;
  if (rule.method === 'declining_balance') {
    const yearly = rule.decliningRatePercent && rule.decliningRatePercent > 0 ? rule.decliningRatePercent / 100 : 2 / (rule.usefulLifeMonths / 12);
    charge = ((cost - accumulated) * yearly) / 12;
  } else {
    charge = (cost - salvage) / rule.usefulLifeMonths;
  }
  return round2(Math.min(left, Math.max(0, charge)), currency);
}

/**
 * What to charge an asset in a run for `period`: every month from the one after it was last charged (or the month it
 * was capitalised) through `period`, so a missed month is caught up. Nothing for a month before it was capitalised.
 */
export function chargeThrough(
  asset: { cost: number; capitalisedMonth: string; accumulated: number; depreciatedThrough?: string | null },
  rule: ClassRule,
  period: string,
  currency?: string | null
): { amount: number; months: number; accumulatedAfter: number; from: string | null } {
  const first = asset.depreciatedThrough ? addMonths(asset.depreciatedThrough, 1) : asset.capitalisedMonth;
  if (monthsBetween(first, period) < 0) return { amount: 0, months: 0, accumulatedAfter: asset.accumulated, from: null };
  let accumulated = asset.accumulated;
  let charged = Math.max(0, monthsBetween(asset.capitalisedMonth, first));
  let amount = 0;
  let months = 0;
  for (let p = first; monthsBetween(p, period) >= 0; p = addMonths(p, 1)) {
    const c = monthCharge(asset.cost, rule, accumulated, charged, currency);
    accumulated = round2(accumulated + c, currency);
    amount = round2(amount + c, currency);
    charged += 1;
    months += 1;
  }
  return { amount, months, accumulatedAfter: accumulated, from: first };
}

/** Gain (positive) or loss (negative) on disposal: what it fetched less its book value. */
export const disposalGain = (cost: number, accumulated: number, proceeds: number, currency?: string | null) => round2(proceeds - (cost - accumulated), currency);
