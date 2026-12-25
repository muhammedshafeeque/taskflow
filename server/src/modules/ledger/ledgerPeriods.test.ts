import { endOfDay, firstOpenDay, fiscalYear, fiscalYearOf, isClosed, parseDay, periodPresets } from './ledgerPeriods';

describe('ledger periods (AUT-159)', () => {
  it('reads a report or lock date as the whole day', () => {
    expect(parseDay('2026-03-31', 'end')!.toISOString()).toBe('2026-03-31T23:59:59.999Z');
    expect(parseDay('2026-03-31', 'start')!.toISOString()).toBe('2026-03-31T00:00:00.000Z');
    expect(parseDay('', 'end')).toBeNull();
    expect(parseDay('not a date', 'end')).toBeNull();
  });

  it('treats everything on or before the lock day as closed and moves to the next day', () => {
    const lock = endOfDay(new Date('2026-03-31'));
    expect(isClosed(new Date('2026-03-31T18:00:00Z'), lock)).toBe(true);
    expect(isClosed(new Date('2026-04-01T00:00:00Z'), lock)).toBe(false);
    expect(isClosed(new Date('2020-01-01'), null)).toBe(false);
    expect(firstOpenDay(lock).toISOString()).toBe('2026-04-01T00:00:00.000Z');
  });

  it('works out the financial year from its start month', () => {
    const apr = fiscalYearOf(new Date('2026-12-25'), 4);
    expect(apr.label).toBe('FY2026-27');
    expect(apr.from.toISOString()).toBe('2026-04-01T00:00:00.000Z');
    expect(apr.to.toISOString()).toBe('2027-03-31T23:59:59.999Z');
    expect(fiscalYearOf(new Date('2026-02-10'), 4).label).toBe('FY2025-26');
    expect(fiscalYear(2026, 1).label).toBe('FY2026');
    expect(fiscalYear(2026, 1).to.toISOString()).toBe('2026-12-31T23:59:59.999Z');
  });

  it('offers financial-year, quarter and month presets', () => {
    const p = Object.fromEntries(periodPresets(new Date('2026-12-25T10:00:00Z'), 4).map((x) => [x.key, x]));
    expect(p.fy).toMatchObject({ from: '2026-04-01', to: '2027-03-31' });
    expect(p.fytd).toMatchObject({ from: '2026-04-01', to: '2026-12-25' });
    expect(p.last_fy).toMatchObject({ from: '2025-04-01', to: '2026-03-31' });
    expect(p.quarter).toMatchObject({ from: '2026-10-01', to: '2026-12-31', label: 'This quarter (Q3 FY2026-27)' });
    expect(p.last_quarter).toMatchObject({ from: '2026-07-01', to: '2026-09-30' });
    expect(p.month).toMatchObject({ from: '2026-12-01', to: '2026-12-31' });
    expect(p.last_month).toMatchObject({ from: '2026-11-01', to: '2026-11-30' });
    // First quarter of the year: the last quarter is Q4 of the year before.
    const may = Object.fromEntries(periodPresets(new Date('2026-05-10'), 4).map((x) => [x.key, x]));
    expect(may.last_quarter).toMatchObject({ from: '2026-01-01', to: '2026-03-31', label: 'Last quarter (Q4 FY2025-26)' });
  });
});
