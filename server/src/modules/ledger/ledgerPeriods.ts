/**
 * Financial-year and period helpers for the books (AUT-159). Pure functions, all in UTC: a "day" is a UTC calendar day,
 * the same way report and lock dates are typed (YYYY-MM-DD).
 */

const DAY = 86_400_000;

/** Start of a UTC day. */
export function startOfDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

/** Last millisecond of a UTC day, so "through 31 March" includes everything dated on 31 March. */
export function endOfDay(d: Date): Date {
  return new Date(startOfDay(d).getTime() + DAY - 1);
}

/** A report or lock date: "YYYY-MM-DD" (or any date) read as a whole UTC day. Null when missing or invalid. */
export function parseDay(value: unknown, edge: 'start' | 'end'): Date | null {
  if (value === undefined || value === null || value === '') return null;
  const d = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(d.getTime())) return null;
  return edge === 'start' ? startOfDay(d) : endOfDay(d);
}

export const dayString = (d: Date) => d.toISOString().slice(0, 10);

/** The day after the lock date: where automatic postings dated in a closed period go. */
export function firstOpenDay(closedThrough: Date): Date {
  return new Date(startOfDay(closedThrough).getTime() + DAY);
}

/** True when an entry dated `date` falls in the closed period. */
export function isClosed(date: Date, closedThrough: Date | null | undefined): boolean {
  return Boolean(closedThrough) && date.getTime() <= endOfDay(closedThrough as Date).getTime();
}

/** The financial year that `date` falls in, given the month (1–12) the year starts. `startYear` is the calendar year it starts in. */
export function fiscalYearOf(date: Date, startMonth: number): { startYear: number; from: Date; to: Date; label: string } {
  const m = Math.min(12, Math.max(1, Math.round(startMonth) || 1));
  const startYear = date.getUTCMonth() + 1 >= m ? date.getUTCFullYear() : date.getUTCFullYear() - 1;
  return fiscalYear(startYear, m);
}

/** The financial year starting in `startMonth` of `startYear`. Labelled FY2026 for calendar years, else FY2026-27. */
export function fiscalYear(startYear: number, startMonth: number): { startYear: number; from: Date; to: Date; label: string } {
  const m = Math.min(12, Math.max(1, Math.round(startMonth) || 1));
  const from = new Date(Date.UTC(startYear, m - 1, 1));
  const to = new Date(Date.UTC(startYear + 1, m - 1, 1) - 1);
  const label = m === 1 ? `FY${startYear}` : `FY${startYear}-${String((startYear + 1) % 100).padStart(2, '0')}`;
  return { startYear, from, to, label };
}

export type PeriodPreset = { key: string; label: string; from: string; to: string };

/**
 * Report periods based on the financial-year start month: this and last financial year, year to date,
 * this and last financial quarter, this and last month.
 */
export function periodPresets(today: Date, startMonth: number): PeriodPreset[] {
  const m = Math.min(12, Math.max(1, Math.round(startMonth) || 1));
  const fy = fiscalYearOf(today, m);
  const last = fiscalYear(fy.startYear - 1, m);
  // Quarter index inside the financial year (0..3).
  const monthsIn = (today.getUTCFullYear() - fy.startYear) * 12 + today.getUTCMonth() - (m - 1);
  const q = Math.floor(monthsIn / 3);
  const quarter = (i: number) => {
    const from = new Date(Date.UTC(fy.startYear, m - 1 + i * 3, 1));
    const to = new Date(Date.UTC(fy.startYear, m - 1 + i * 3 + 3, 1) - 1);
    return { from, to };
  };
  const thisQ = quarter(q);
  const lastQ = quarter(q - 1);
  const thisMonth = { from: new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1)), to: new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 1) - 1) };
  const lastMonth = { from: new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 1, 1)), to: new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1) - 1) };
  const p = (key: string, label: string, r: { from: Date; to: Date }): PeriodPreset => ({ key, label, from: dayString(r.from), to: dayString(r.to) });
  return [
    p('fy', `This financial year (${fy.label})`, fy),
    p('fytd', `${fy.label} to date`, { from: fy.from, to: today }),
    p('last_fy', `Last financial year (${last.label})`, last),
    p('quarter', `This quarter (Q${q + 1} ${fy.label})`, thisQ),
    p('last_quarter', q === 0 ? `Last quarter (Q4 ${last.label})` : `Last quarter (Q${q} ${fy.label})`, lastQ),
    p('month', 'This month', thisMonth),
    p('last_month', 'Last month', lastMonth),
  ];
}
