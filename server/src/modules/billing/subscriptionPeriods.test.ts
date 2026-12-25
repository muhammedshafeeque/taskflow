import { addCycles, prorate, servicePeriod, usagePeriod } from './subscriptionPeriods';

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const ymd = (x: Date) => x.toISOString().slice(0, 10);

describe('subscription periods (AUT-152)', () => {
  it('moves by cycles, keeping the day of the month where it can', () => {
    expect(ymd(addCycles(d('2026-01-31'), 'monthly'))).toBe('2026-02-28');
    expect(ymd(addCycles(d('2026-03-15'), 'quarterly'))).toBe('2026-06-15');
    expect(ymd(addCycles(d('2024-02-29'), 'annual'))).toBe('2025-02-28');
    expect(ymd(addCycles(d('2026-03-15'), 'monthly', -1))).toBe('2026-02-15');
  });

  it('in advance an invoice bills the period ahead, in arrears the one just ended', () => {
    const ahead = servicePeriod(d('2026-03-01'), 'monthly', 'advance');
    expect([ymd(ahead.start), ymd(ahead.lastDay), ahead.days]).toEqual(['2026-03-01', '2026-03-31', 31]);
    const behind = servicePeriod(d('2026-03-01'), 'monthly', 'arrears');
    expect([ymd(behind.start), ymd(behind.lastDay), behind.days]).toEqual(['2026-02-01', '2026-02-28', 28]);
    const usage = usagePeriod(d('2026-03-01'), 'monthly');
    expect([ymd(usage.start), ymd(usage.lastDay)]).toEqual(['2026-02-01', '2026-02-28']);
  });
});

describe('proration (AUT-152)', () => {
  // A 30-day April, billed on 1 April for April (advance) or on 1 May for April (arrears).
  const base = { startDate: d('2026-01-01'), cycle: 'monthly' as const };

  it('in advance: charges the days left at the difference', () => {
    const p = prorate({ ...base, oldAmount: 100, newAmount: 160, effective: d('2026-04-21'), nextBillingDate: d('2026-05-01'), timing: 'advance' });
    expect(p).toMatchObject({ amount: 20, days: 10, periodDays: 30 });
    expect([ymd(p!.periodStart), ymd(p!.periodLastDay)]).toEqual(['2026-04-21', '2026-04-30']);
  });

  it('in advance: credits the days left when the price goes down', () => {
    const p = prorate({ ...base, oldAmount: 300, newAmount: 150, effective: d('2026-04-16'), nextBillingDate: d('2026-05-01'), timing: 'advance' });
    expect(p).toMatchObject({ amount: -75, days: 15 });
    expect(p!.description).toMatch(/credit/);
  });

  it('in arrears: puts right the days before the change, since the whole period is billed at the new price', () => {
    const p = prorate({ ...base, oldAmount: 100, newAmount: 160, effective: d('2026-04-21'), nextBillingDate: d('2026-05-01'), timing: 'arrears' });
    // 20 days at the old price instead of the new: 20/30 × (100 − 160) = −40.
    expect(p).toMatchObject({ amount: -40, days: 20 });
    expect([ymd(p!.periodStart), ymd(p!.periodLastDay)]).toEqual(['2026-04-01', '2026-04-20']);
  });

  it('settles nothing outside the current period, for no change, or before anything was billed in advance', () => {
    expect(prorate({ ...base, oldAmount: 100, newAmount: 100, effective: d('2026-04-21'), nextBillingDate: d('2026-05-01') })).toBeNull();
    expect(prorate({ ...base, oldAmount: 100, newAmount: 200, effective: d('2026-05-02'), nextBillingDate: d('2026-05-01') })).toBeNull();
    expect(prorate({ ...base, oldAmount: 100, newAmount: 200, effective: d('2026-04-21'), nextBillingDate: null })).toBeNull();
    expect(prorate({ startDate: d('2026-05-01'), cycle: 'monthly', oldAmount: 100, newAmount: 200, effective: d('2026-04-21'), nextBillingDate: d('2026-05-01') })).toBeNull();
    // On the first day of the period in arrears nothing was used at the old price.
    expect(prorate({ ...base, oldAmount: 100, newAmount: 200, effective: d('2026-04-01'), nextBillingDate: d('2026-05-01'), timing: 'arrears' })).toBeNull();
  });
});
