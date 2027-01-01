/**
 * Money in its currency's own decimal places (AUT-257): 3 for KWD, BHD, OMR, JOD and TND, 0 for JPY, KRW and VND,
 * 2 for most. Read from the shipped ISO 4217 list, so it needs no database; an unknown code gets 2.
 */
import currencies from '../modules/core/referenceData/lists/currencies.json';

const DIGITS = new Map((currencies.rows as Array<{ code: string; decimalDigits: number }>).map((c) => [c.code, c.decimalDigits]));

/** Currencies a platform administrator added (AUT-361), with the decimal places they were given (AUT-368). */
const ADDED = new Map<string, number>();

/** Take the decimal places of added currencies; a code in the shipped list keeps its ISO value. */
export function setAddedCurrencyDigits(rows: Array<{ code: string; decimalDigits?: number | null }>): void {
  ADDED.clear();
  for (const r of rows) {
    const c = String(r.code ?? '').trim().toUpperCase();
    const d = Number(r.decimalDigits);
    if (c && !DIGITS.has(c) && Number.isInteger(d) && d >= 0 && d <= 4) ADDED.set(c, d);
  }
}

/** The added currencies' decimal places, for the web app. */
export function addedCurrencyDigits(): Record<string, number> {
  return Object.fromEntries(ADDED);
}

/** Decimal places of a currency (ISO 4217 minor units, or what an added currency was given). */
export function currencyDigits(code?: string | null): number {
  const c = String(code ?? '').trim().toUpperCase();
  return DIGITS.get(c) ?? ADDED.get(c) ?? 2;
}

/** Round an amount to its currency's decimal places (2 when no currency is given, as before). */
export function roundMoney(amount: unknown, code?: string | null): number {
  const f = 10 ** currencyDigits(code);
  return Math.round((Number(amount) || 0) * f) / f;
}

/** An amount with its currency's decimal places and thousands separators, e.g. "1,234.500" for KWD. */
export function formatMoney(amount: unknown, code?: string | null, locale = 'en-US'): string {
  const d = currencyDigits(code);
  return (Number(amount) || 0).toLocaleString(locale, { minimumFractionDigits: d, maximumFractionDigits: d });
}
