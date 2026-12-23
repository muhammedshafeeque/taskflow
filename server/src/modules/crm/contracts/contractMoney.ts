/**
 * Money on contract dashboards, kept per currency (AUT-136). Values in different currencies are never added
 * together: each figure gives a total per currency, plus `value` in the dashboard's main currency only.
 */
export type CurrencyValue = { currency: string; value: number };
type Row = { value?: number | null; currency?: string | null };

const cur = (r: Row) => (r.currency || 'USD').toUpperCase();

/** Totals per currency, biggest count of contracts first. */
export function totalsByCurrency(rows: Row[]): CurrencyValue[] {
  const totals = new Map<string, { value: number; n: number }>();
  for (const r of rows) {
    const t = totals.get(cur(r)) ?? { value: 0, n: 0 };
    t.value += Number(r.value) || 0;
    t.n += 1;
    totals.set(cur(r), t);
  }
  return [...totals.entries()]
    .sort((a, b) => b[1].n - a[1].n || a[0].localeCompare(b[0]))
    .map(([currency, t]) => ({ currency, value: Math.round(t.value * 100) / 100 }));
}

/** The currency most contracts use (ties by name), or the fallback when there are none. */
export function mainCurrencyOf(rows: Row[], fallback = 'USD'): string {
  return totalsByCurrency(rows)[0]?.currency ?? fallback;
}

/** A dashboard figure: the main-currency total and every currency's total. */
export function moneyFigure(rows: Row[], main: string): { value: number; values: CurrencyValue[] } {
  const values = totalsByCurrency(rows);
  return { value: values.find((v) => v.currency === main)?.value ?? 0, values };
}
