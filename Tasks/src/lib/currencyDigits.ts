/**
 * A currency's decimal places (AUT-257): ISO 4217 minor units, the same table the server rounds with. Browsers
 * format with CLDR's display digits, which differ for a few (IDR, IQD), so amounts use this instead.
 */
const DIGITS: Record<string, number> = {
  BIF: 0, CLP: 0, DJF: 0, GNF: 0, ISK: 0, JPY: 0, KMF: 0, KRW: 0, PYG: 0, RWF: 0, UGX: 0, UYI: 0, VND: 0, VUV: 0, XAF: 0, XOF: 0, XPF: 0,
  BHD: 3, IQD: 3, JOD: 3, KWD: 3, LYD: 3, OMR: 3, TND: 3,
  CLF: 4, UYW: 4,
};

export function currencyDigits(code?: string | null): number {
  return DIGITS[String(code ?? '').trim().toUpperCase()] ?? 2;
}

/** An amount with its currency, in the currency's decimal places: "KWD 1,234.500", "¥1,235". */
export function formatCurrency(n: number | null | undefined, currency: string, locale?: string): string {
  const d = currencyDigits(currency);
  try {
    return new Intl.NumberFormat(locale, { style: 'currency', currency, minimumFractionDigits: d, maximumFractionDigits: d }).format(n || 0);
  } catch {
    return `${(n || 0).toFixed(d)} ${currency}`;
  }
}

/** Round to the currency's decimal places, as the server does. */
export function roundCurrency(n: number, currency?: string | null): number {
  const f = 10 ** currencyDigits(currency);
  return Math.round((Number(n) || 0) * f) / f;
}
