/**
 * Base-currency amounts for the books (AUT-157). Every journal entry keeps its own currency; each line also keeps the
 * amount in the workspace's base currency, at the rate on the entry's date. Rates come from Core → Exchange rates,
 * which are stored per currency as "rate to USD" with the day they apply from, so any two currencies convert through
 * USD. A rate is only used from its day on: an entry dated before a currency's first rate has no base amount.
 *
 * Pure functions only; the ledger service loads the rates.
 */

import { roundMoney } from '../../shared/money';

/** Rounded to the currency's decimal places (AUT-359); 2 when none is given. */
const round2 = (n: number, currency?: string | null) => roundMoney(n, currency);

export type RateRow = { currencyCode: string; rateToUsd: number; effectiveFrom: Date | string };

/** Rate to USD for a currency on a day: the latest rate on or before it. USD is always 1. */
export function rateLookup(rows: RateRow[]) {
  const byCode = new Map<string, Array<{ at: number; rate: number }>>();
  for (const r of rows) {
    const code = String(r.currencyCode).toUpperCase();
    if (!(r.rateToUsd > 0)) continue;
    const list = byCode.get(code) ?? [];
    list.push({ at: new Date(r.effectiveFrom).getTime(), rate: r.rateToUsd });
    byCode.set(code, list);
  }
  for (const list of byCode.values()) list.sort((a, b) => a.at - b.at);
  return (code: string, on: Date): number | null => {
    const c = String(code || '').toUpperCase();
    if (c === 'USD') return 1;
    const list = byCode.get(c);
    if (!list) return null;
    const t = on.getTime();
    let found: number | null = null;
    for (const x of list) {
      if (x.at <= t) found = x.rate;
      else break;
    }
    return found;
  };
}

/** How many units of `base` one unit of `from` is worth on a day, or null when either rate is missing. */
export function rateToBase(lookup: (code: string, on: Date) => number | null, from: string, base: string, on: Date): number | null {
  const f = String(from || '').toUpperCase();
  const b = String(base || '').toUpperCase();
  if (!f || f === b) return 1;
  const rf = lookup(f, on);
  const rb = lookup(b, on);
  if (!rf || !rb) return null;
  return Math.round((rf / rb) * 1e10) / 1e10;
}

/**
 * Base amounts for each line at `rate`. Rounding each line can leave the entry a cent out of balance in the base
 * currency; that cent goes on the largest line so base debits always equal base credits.
 */
export function baseLines(lines: Array<{ debit?: number; credit?: number }>, rate: number, baseCurrency?: string | null): Array<{ baseDebit: number; baseCredit: number }> {
  const R = (n: number) => round2(n, baseCurrency);
  const out = lines.map((l) => ({ baseDebit: R((Number(l.debit) || 0) * rate), baseCredit: R((Number(l.credit) || 0) * rate) }));
  const diff = R(out.reduce((s, l) => s + l.baseDebit - l.baseCredit, 0));
  if (diff !== 0 && out.length) {
    let big = 0;
    out.forEach((l, i) => {
      if (Math.max(l.baseDebit, l.baseCredit) > Math.max(out[big].baseDebit, out[big].baseCredit)) big = i;
    });
    if (out[big].baseDebit > 0) out[big].baseDebit = R(out[big].baseDebit - diff);
    else out[big].baseCredit = R(out[big].baseCredit + diff);
  }
  return out;
}

/**
 * The exchange difference when a receivable or payable booked at one rate is settled at another. `controlSide` is the
 * side the settlement put on the receivable or payable (a payment credits the receivable, a bill payment debits the
 * payable). `settledBase` is what it put there in the base currency, `bookedBase` what it should have taken off at the
 * document's own rate. Returns the line that puts the control account right, with the exchange gain or loss on the
 * other side, or null when there is nothing to adjust.
 */
export function exchangeDifference(controlSide: 'debit' | 'credit', settledBase: number, bookedBase: number, baseCurrency?: string | null): { controlAdjustment: 'debit' | 'credit'; amount: number; gain: boolean } | null {
  const over = round2(settledBase - bookedBase, baseCurrency);
  if (!over) return null;
  // Too much came off the control account: put it back. Too little: take more off.
  const controlAdjustment: 'debit' | 'credit' = (controlSide === 'credit') === over > 0 ? 'debit' : 'credit';
  // The exchange account takes the other side: a credit there is a gain.
  return { controlAdjustment, amount: Math.abs(over), gain: controlAdjustment === 'debit' };
}
