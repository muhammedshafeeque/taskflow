import { SETTLEMENT_RULE_DEFAULTS, encashmentAmount, gratuityAmount, gratuityYears, serviceLength, settlementTotals } from './settlement';

const g = { ...SETTLEMENT_RULE_DEFAULTS.gratuity, enabled: true };

describe('full and final settlement sums (AUT-182)', () => {
  it('pays leave days at a day of the monthly pay', () => {
    expect(encashmentAmount(10, 30000, 30)).toBe(10000);
    expect(encashmentAmount(2.5, 26000, 26)).toBe(2500);
    expect(encashmentAmount(0, 30000, 30)).toBe(0);
    expect(encashmentAmount(-1, 30000, 30)).toBe(0);
  });

  it('counts the years and months served, the last day included', () => {
    expect(serviceLength(new Date('2020-01-01'), new Date('2025-12-31'))).toEqual({ years: 6, months: 0 });
    expect(serviceLength(new Date('2020-01-15'), new Date('2025-08-14'))).toEqual({ years: 5, months: 7 });
    expect(serviceLength(new Date('2026-01-10'), new Date('2026-01-20'))).toEqual({ years: 0, months: 0 });
  });

  it('rounds a long enough part year up for gratuity', () => {
    expect(gratuityYears({ years: 5, months: 7 }, 6)).toBe(6);
    expect(gratuityYears({ years: 5, months: 5 }, 6)).toBe(5);
    expect(gratuityYears({ years: 5, months: 11 }, 0)).toBe(5);
  });

  it('works out gratuity once eligible, within the cap', () => {
    // 15 days × 6 years × 26,000 ÷ 26.
    expect(gratuityAmount(g, { years: 5, months: 7 }, 26000)).toEqual({ years: 6, amount: 90000, eligible: true });
    expect(gratuityAmount(g, { years: 4, months: 11 }, 26000)).toMatchObject({ amount: 0, eligible: false });
    expect(gratuityAmount({ ...g, cap: 50000 }, { years: 10, months: 0 }, 26000).amount).toBe(50000);
    expect(gratuityAmount({ ...g, enabled: false }, { years: 10, months: 0 }, 26000)).toMatchObject({ amount: 0, eligible: false });
  });

  it('adds up what is counted; waived lines are left out and a negative net is owed', () => {
    const lines = [
      { key: 'a', name: 'Encashment', amount: 10000, kind: 'earning' as const, source: 'encashment' },
      { key: 'b', name: 'Notice', amount: 4000, kind: 'deduction' as const, source: 'notice' },
      { key: 'c', name: 'Laptop', amount: 50000, kind: 'deduction' as const, source: 'asset', waived: true },
    ];
    expect(settlementTotals(lines)).toEqual({ earnings: 10000, deductions: 4000, net: 6000 });
    expect(settlementTotals([lines[1]]).net).toBe(-4000);
  });
});
