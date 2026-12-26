/**
 * AUT-194: exchange rates and conversion, as pure functions.
 *
 * A rate row says "1 unit of currencyCode is worth `rate` units of baseCurrencyCode from effectiveFrom on". New rows
 * use the workspace's base currency. Rows saved before AUT-194 have only `rateToUsd` and count as rates against USD,
 * and rows saved before a change of base currency keep the old base; both still convert, through a rate between the
 * old base and the new one, so history never has to be rewritten to stay usable.
 */
export type FxRow = {
  currencyCode: string;
  effectiveFrom: Date | string;
  rate?: number | null;
  rateToUsd?: number | null;
  baseCurrencyCode?: string | null;
};

type Point = { at: number; rate: number; pivot: string };

const up = (c: unknown) => String(c ?? '').trim().toUpperCase();

/** The rate and the currency it is against for one row, or null for a row without a usable rate. */
export function rowRate(r: FxRow): { rate: number; pivot: string } | null {
  const rate = Number(r.rate ?? r.rateToUsd);
  if (!Number.isFinite(rate) || rate <= 0) return null;
  return { rate, pivot: up(r.baseCurrencyCode) || 'USD' };
}

/**
 * Rates to `base` for any currency on any day: the latest row on or before that day. Returns null when no chain of
 * rates links the currency to the base on that day.
 */
export function rateToBaseFrom(rows: FxRow[], base: string) {
  const b = up(base) || 'USD';
  const byCode = new Map<string, Point[]>();
  for (const r of rows) {
    const rr = rowRate(r);
    if (!rr) continue;
    const code = up(r.currencyCode);
    if (!code || code === rr.pivot) continue;
    const list = byCode.get(code) ?? [];
    list.push({ at: new Date(r.effectiveFrom).getTime(), ...rr });
    byCode.set(code, list);
  }
  for (const list of byCode.values()) list.sort((x, y) => x.at - y.at);
  const latest = (code: string, t: number, pivot?: string): Point | null => {
    let found: Point | null = null;
    for (const p of byCode.get(code) ?? []) {
      if (p.at > t) break;
      if (!pivot || p.pivot === pivot) found = p;
    }
    return found;
  };
  /** Units of the base for one unit of `pivot`, straight from a rate between the two. */
  const pivotFactor = (pivot: string, t: number): number | null => {
    if (pivot === b) return 1;
    const direct = latest(pivot, t, b);
    if (direct) return direct.rate;
    const back = latest(b, t, pivot);
    if (back) return 1 / back.rate;
    return null;
  };
  return (code: string, on: Date = new Date()): number | null => {
    const c = up(code) || b;
    if (c === b) return 1;
    const t = on.getTime();
    const row = latest(c, t);
    // A currency with no rows of its own can still be the one other rows are against (USD before AUT-194).
    const own = row ?? { rate: 1, pivot: c, at: t };
    const f = pivotFactor(own.pivot, t);
    if (f === null) return null;
    return Math.round(own.rate * f * 1e10) / 1e10;
  };
}

/** Convert an amount between two currencies through the base on a day; null when a rate is missing. */
export function convertWith(rateToBase: (code: string, on?: Date) => number | null, amount: number, from: string, to: string, on: Date = new Date()): number | null {
  if (up(from) === up(to)) return amount;
  const rf = rateToBase(from, on);
  const rt = rateToBase(to, on);
  if (rf === null || rt === null || rt === 0) return null;
  return (amount * rf) / rt;
}

/** Whole days since a rate took effect. */
export const ageInDays = (effectiveFrom: Date | string, now: Date = new Date()) => Math.max(0, Math.floor((now.getTime() - new Date(effectiveFrom).getTime()) / 86_400_000));

/** Rates as most providers give them (units of each currency for one unit of `base`) turned into rates to the base. */
export function ratesFromUnitsPerBase(unitsPerBase: Record<string, number>, base: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const [code, units] of Object.entries(unitsPerBase)) {
    const u = Number(units);
    if (up(code) === up(base) || !Number.isFinite(u) || u <= 0) continue;
    out.set(up(code), Math.round((1 / u) * 1e10) / 1e10);
  }
  return out;
}
