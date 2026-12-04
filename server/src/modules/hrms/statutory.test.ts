import { amountsFor, appliesTo, progressiveTax, roundBy, statutoryLines, wageFor, type Rule } from './statutory';

const rule = (r: Partial<Rule>): Rule =>
  ({
    _id: 'r',
    code: 'X',
    name: 'Rule',
    active: true,
    basis: 'basic',
    components: [],
    calc: 'percent',
    employeeRate: 0,
    employerRate: 0,
    employeeAmount: 0,
    employerAmount: 0,
    slabs: [],
    wageCap: null,
    applyUpTo: null,
    locations: [],
    exemptEmployeeIds: [],
    rounding: 'nearest',
    currency: '',
    ...r,
  }) as Rule;

const EARNINGS = [
  { name: 'Basic', amount: 20_000 },
  { name: 'HRA', amount: 8_000 },
  { name: 'Other allowance', amount: 2_000 },
  { name: 'Overtime 2h at 1.5×', amount: 500 },
];

describe('statutory maths (AUT-59)', () => {
  it('picks the wage each rule is worked out on', () => {
    expect(wageFor({ basis: 'basic', components: [] }, EARNINGS, 3)).toBe(20_000);
    expect(wageFor({ basis: 'salary', components: [] }, EARNINGS, 3)).toBe(30_000);
    expect(wageFor({ basis: 'gross', components: [] }, EARNINGS, 3)).toBe(30_500);
    expect(wageFor({ basis: 'components', components: ['basic', 'HRA'] }, EARNINGS, 3)).toBe(28_000);
  });

  it('works out a capped percentage with employer and employee shares (provident fund style)', () => {
    const pf = rule({ calc: 'percent', employeeRate: 12, employerRate: 12, wageCap: 15_000 });
    expect(amountsFor(pf, 20_000)).toEqual({ base: 15_000, employee: 1800, employer: 1800 });
    expect(amountsFor(pf, 10_000)).toEqual({ base: 10_000, employee: 1200, employer: 1200 });
  });

  it('applies only up to a wage limit (state insurance style), rounding up', () => {
    const esi = rule({ basis: 'gross', calc: 'percent', employeeRate: 0.75, employerRate: 3.25, applyUpTo: 21_000, rounding: 'up' });
    expect(amountsFor(esi, 18_250)).toEqual({ base: 18_250, employee: 137, employer: 594 });
    expect(amountsFor(esi, 21_001)).toBeNull();
  });

  it('takes slab amounts by the band the wage falls in (professional tax style)', () => {
    const pt = rule({
      calc: 'slab',
      basis: 'gross',
      slabs: [
        { from: 0, to: 14_999, employeeAmount: 0 },
        { from: 15_000, to: 19_999, employeeAmount: 150 },
        { from: 20_000, to: null, employeeAmount: 200 },
      ],
    });
    expect(amountsFor(pt, 12_000)).toEqual({ base: 12_000, employee: 0, employer: 0 });
    expect(amountsFor(pt, 15_000)?.employee).toBe(150);
    expect(amountsFor(pt, 50_000)?.employee).toBe(200);
  });

  it('withholds progressive yearly tax a twelfth at a time', () => {
    const bands = [
      { from: 0, to: 300_000, employeeRate: 0 },
      { from: 300_000, to: 700_000, employeeRate: 5 },
      { from: 700_000, to: null, employeeRate: 10 },
    ];
    expect(progressiveTax(900_000, bands)).toBe(20_000 + 20_000);
    expect(amountsFor(rule({ calc: 'progressive', basis: 'gross', slabs: bands }), 75_000)).toEqual({ base: 75_000, employee: 3333, employer: 0 });
  });

  it('fixed amounts need some wage, and rounding can be switched', () => {
    const fixed = rule({ calc: 'fixed', employeeAmount: 25.5, employerAmount: 10, rounding: 'none' });
    expect(amountsFor(fixed, 1)).toEqual({ base: 1, employee: 25.5, employer: 10 });
    expect(amountsFor(fixed, 0)).toBeNull();
    expect([roundBy(10.2, 'up'), roundBy(10.8, 'down'), roundBy(10.5, 'nearest'), roundBy(10.555, 'none')]).toEqual([11, 10, 11, 10.56]);
  });

  it('applies by location, currency and exemption', () => {
    const e = { _id: 'e1', location: 'Kerala', currency: 'INR' };
    expect(appliesTo(rule({ locations: ['kerala', 'Karnataka'] }), e)).toBe(true);
    expect(appliesTo(rule({ locations: ['Karnataka'] }), e)).toBe(false);
    expect(appliesTo(rule({ currency: 'USD' }), e)).toBe(false);
    expect(appliesTo(rule({ exemptEmployeeIds: ['e1' as never] }), e)).toBe(false);
    expect(appliesTo(rule({ active: false }), e)).toBe(false);
  });

  it('gives one line per rule that comes to something', () => {
    const lines = statutoryLines(
      [rule({ _id: 'pf' as never, code: 'PF', name: 'Provident fund', employeeRate: 12, employerRate: 12 }), rule({ _id: 'z' as never, code: 'Z', calc: 'slab', slabs: [{ from: 0, to: null }] })],
      { _id: 'e', location: '', currency: 'INR' },
      EARNINGS,
      3
    );
    expect(lines).toEqual([{ ruleId: 'pf', code: 'PF', name: 'Provident fund', base: 20_000, employee: 2400, employer: 2400 }]);
  });
});
