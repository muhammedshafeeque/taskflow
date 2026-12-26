import { annualTax, itemAmount, monthsLeft, projectTax, sectionDeductions, yearPeriods, type TaxRegime, type TaxSection } from './taxPlanning';

const oldRegime: TaxRegime = { code: 'old', name: 'Old', bands: [{ from: 0, to: 250000, rate: 0 }, { from: 250000, to: 500000, rate: 5 }, { from: 500000, to: 1000000, rate: 20 }, { from: 1000000, rate: 30 }], standardDeduction: 50000, allowsSections: true, rebateIncomeLimit: 500000, rebateMax: 12500, cessPercent: 4 };
const sections: TaxSection[] = [
  { code: '80C', name: 'Investments', limit: 150000, regimes: ['old'] },
  { code: 'HRA', name: 'Rent', limit: null, regimes: ['old'], needsLandlord: true },
];

describe('tax planning maths (AUT-186)', () => {
  it('lists the twelve months of a year and the months left', () => {
    expect(yearPeriods('2026-04')).toEqual(['2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12', '2027-01', '2027-02', '2027-03']);
    expect(monthsLeft('2026-04', '2026-04')).toBe(12);
    expect(monthsLeft('2026-04', '2027-03')).toBe(1);
    expect(monthsLeft('2026-04', '2026-12', '2027-01')).toBe(2);
    expect(monthsLeft('2026-04', '2025-12')).toBe(0);
  });

  it('counts declared amounts until the proof deadline, then only verified ones; rejected counts nothing', () => {
    expect(itemAmount({ section: '80C', declared: 100000, status: 'declared' }, false)).toBe(100000);
    expect(itemAmount({ section: '80C', declared: 100000, status: 'submitted' }, true)).toBe(0);
    expect(itemAmount({ section: '80C', declared: 100000, verifiedAmount: 80000, status: 'verified' }, true)).toBe(80000);
    expect(itemAmount({ section: '80C', declared: 100000, status: 'rejected' }, false)).toBe(0);
  });

  it('caps each section and ignores sections in a regime that allows none', () => {
    const items = [
      { section: '80C', declared: 120000, status: 'declared' as const },
      { section: '80C', declared: 60000, status: 'declared' as const },
      { section: 'HRA', declared: 90000, status: 'declared' as const },
    ];
    expect(sectionDeductions(items, sections, oldRegime, false).total).toBe(240000);
    expect(sectionDeductions(items, sections, { ...oldRegime, allowsSections: false }, false).total).toBe(0);
  });

  it('works out the year’s tax with bands, rebate and cess', () => {
    expect(annualTax(500000, oldRegime)).toBe(0);
    expect(annualTax(1000000, oldRegime)).toBe(117000);
  });

  it('spreads what is left of the year’s tax over the months left', () => {
    const p = projectTax({ taxYear: '2026-27', regime: oldRegime, earlierGross: 0, earlierTax: 0, thisGross: 100000, regularGross: 100000, monthsLeft: 12, deductions: 150000 });
    expect(p.projectedGross).toBe(1200000);
    expect(p.taxable).toBe(1000000);
    expect(p.annualTax).toBe(117000);
    expect(p.thisMonth).toBe(9750);
    const later = projectTax({ taxYear: '2026-27', regime: oldRegime, earlierGross: 600000, earlierTax: 58500, thisGross: 100000, regularGross: 100000, monthsLeft: 6, deductions: 0 });
    expect(later.annualTax).toBe(163800);
    expect(later.thisMonth).toBe(Math.round((163800 - 58500) / 6));
  });
});
