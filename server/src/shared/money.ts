/**
 * Money in its currency's own decimal places (AUT-257): 3 for KWD, BHD, OMR, JOD and TND, 0 for JPY, KRW and VND,
 * 2 for most. Read from the shipped ISO 4217 list, so it needs no database; an unknown code gets 2.
 */
import currencies from '../modules/core/referenceData/lists/currencies.json';

const DIGITS = new Map((currencies.rows as Array<{ code: string; decimalDigits: number }>).map((c) => [c.code, c.decimalDigits]));

/** Decimal places of a currency (ISO 4217 minor units). */
export function currencyDigits(code?: string | null): number {
  return DIGITS.get(String(code ?? '').trim().toUpperCase()) ?? 2;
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
