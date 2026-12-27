/**
 * Pure helpers for the assets dashboard, the warranty list and coverage reminders (AUT-206).
 * Kept free of the database so they can be unit tested.
 */

export type LicenseBillingPeriod = 'monthly' | 'yearly';
export const LICENSE_BILLING_PERIODS: LicenseBillingPeriod[] = ['monthly', 'yearly'];

const DAY = 24 * 60 * 60 * 1000;

/** What one licence costs a year: seat cost × seats, times 12 when seats are billed monthly. */
export function licenseAnnualCost(l: { seatCost?: number | null; seatsTotal?: number | null; billingPeriod?: string | null }): number {
  const perPeriod = (Number(l.seatCost) || 0) * (Number(l.seatsTotal) || 0);
  return round2(l.billingPeriod === 'monthly' ? perPeriod * 12 : perPeriod);
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Adds amounts per currency, largest first, never mixing two currencies into one number. */
export function sumByCurrency<T>(rows: T[], amount: (row: T) => number, currency: (row: T) => string | undefined | null, fallback = 'USD'): Array<{ currency: string; amount: number }> {
  const totals = new Map<string, number>();
  for (const r of rows) {
    const a = Number(amount(r)) || 0;
    if (!a) continue;
    const c = String(currency(r) || fallback).toUpperCase();
    totals.set(c, (totals.get(c) ?? 0) + a);
  }
  return [...totals.entries()].map(([c, a]) => ({ currency: c, amount: round2(a) })).sort((x, y) => y.amount - x.amount);
}

/**
 * Converts per-currency totals into one figure in `base`, or returns null with the currencies that have no rate,
 * so the dashboard never shows a sum that silently left a currency out.
 */
export function convertTotals(
  totals: Array<{ currency: string; amount: number }>,
  base: string,
  convert: (amount: number, from: string, to: string) => number | null
): { amount: number | null; missingRates: string[] } {
  let sum = 0;
  const missing: string[] = [];
  for (const t of totals) {
    const v = t.currency === base ? t.amount : convert(t.amount, t.currency, base);
    if (v === null || v === undefined || Number.isNaN(v)) missing.push(t.currency);
    else sum += v;
  }
  return { amount: missing.length ? null : round2(sum), missingRates: missing };
}

/** Whole days from now until a date; negative once it has passed. */
export function daysUntil(date: Date | string, now: Date = new Date()): number {
  return Math.ceil((new Date(date).getTime() - now.getTime()) / DAY);
}

/** Mongo filter for active (not retired) items whose `field` ends between now and `days` ahead. */
export function expiringWithin(field: 'warrantyExpiry' | 'amcExpiry', days: number, now: Date = new Date()): Record<string, unknown> {
  const until = new Date(now.getTime() + Math.max(0, days) * DAY);
  return { [field]: { $gte: now, $lte: until }, status: { $nin: ['retired', 'disposed'] } };
}

/** Mongo filter for active (not retired) items whose `field` has already ended. */
export function alreadyExpired(field: 'warrantyExpiry' | 'amcExpiry', now: Date = new Date()): Record<string, unknown> {
  return { [field]: { $lt: now }, status: { $nin: ['retired', 'disposed'] } };
}

export const COVERAGE_REMINDER_DAYS = [30, 7];

/** The reminder window (30 or 7 days out) a coverage end date falls into today, or null. */
export function coverageBucket(date: Date | string, now: Date = new Date(), windows: number[] = COVERAGE_REMINDER_DAYS): number | null {
  const left = (new Date(date).getTime() - now.getTime()) / DAY;
  if (left < 0) return null;
  const hit = windows.filter((w) => left <= w);
  return hit.length ? Math.min(...hit) : null;
}
