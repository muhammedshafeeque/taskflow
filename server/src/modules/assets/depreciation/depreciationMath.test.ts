import { addMonths, chargeThrough, disposalGain, monthCharge, monthsBetween, salvageOf, type ClassRule } from './depreciationMath';

// AUT-212: depreciation arithmetic.
const SL: ClassRule = { method: 'straight_line', usefulLifeMonths: 36, salvagePercent: 10 };
const DB: ClassRule = { method: 'declining_balance', usefulLifeMonths: 60, salvagePercent: 0 };

describe('depreciation arithmetic', () => {
  it('counts months', () => {
    expect(monthsBetween('2026-11', '2027-02')).toBe(3);
    expect(addMonths('2026-12', 1)).toBe('2027-01');
    expect(addMonths('2027-01', -1)).toBe('2026-12');
  });

  it('charges straight-line evenly and stops at salvage', () => {
    // 1,20,000 laptop, 10% salvage, 3 years: (120000 − 12000) / 36 = 3000 a month.
    expect(salvageOf(120000, SL)).toBe(12000);
    expect(monthCharge(120000, SL, 0, 0)).toBe(3000);
    const all = chargeThrough({ cost: 120000, capitalisedMonth: '2026-01', accumulated: 0 }, SL, '2030-12');
    expect(all.months).toBe(60);
    expect(all.amount).toBe(108000);
    expect(all.accumulatedAfter).toBe(108000);
  });

  it('charges declining balance on the book value, at double the straight-line rate by default', () => {
    // 60 months: 40% a year, 1,000 a month on 30,000 at the start.
    expect(monthCharge(30000, DB, 0, 0)).toBe(1000);
    expect(monthCharge(30000, DB, 1000, 1)).toBe(966.67);
    expect(monthCharge(30000, { ...DB, decliningRatePercent: 24 }, 0, 0)).toBe(600);
    // The last month takes it down to salvage.
    const all = chargeThrough({ cost: 30000, capitalisedMonth: '2026-01', accumulated: 0 }, DB, '2030-12');
    expect(all.accumulatedAfter).toBe(30000);
  });

  it('catches up missed months and charges nothing before capitalisation or twice for a month', () => {
    const asset = { cost: 120000, capitalisedMonth: '2026-11', accumulated: 0 };
    expect(chargeThrough(asset, SL, '2026-10')).toMatchObject({ amount: 0, months: 0 });
    expect(chargeThrough(asset, SL, '2026-11')).toMatchObject({ amount: 3000, months: 1, from: '2026-11' });
    expect(chargeThrough({ ...asset, accumulated: 3000, depreciatedThrough: '2026-11' }, SL, '2027-01')).toMatchObject({ amount: 6000, months: 2, from: '2026-12' });
    expect(chargeThrough({ ...asset, accumulated: 3000, depreciatedThrough: '2026-11' }, SL, '2026-11')).toMatchObject({ amount: 0, months: 0 });
  });

  it('works out gain or loss on disposal from book value', () => {
    expect(disposalGain(120000, 90000, 40000)).toBe(10000);
    expect(disposalGain(120000, 90000, 0)).toBe(-30000);
  });
});
