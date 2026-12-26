import { LOAN_POLICY_DEFAULTS, instalmentPlan, interestPart, limitFor, loanInterest, monthAfter, nextRecovery } from './loans';

describe('advance and loan sums (AUT-187)', () => {
  it('splits a total into equal instalments, the last one taking the rounding', () => {
    expect(instalmentPlan(9000, 3)).toEqual([3000, 3000, 3000]);
    expect(instalmentPlan(1000, 3)).toEqual([333.33, 333.33, 333.34]);
    expect(instalmentPlan(500, 1)).toEqual([500]);
    expect(instalmentPlan(500, 0)).toEqual([500]);
    expect(instalmentPlan(1000, 3).reduce((a, b) => a + b, 0)).toBeCloseTo(1000, 2);
  });

  it('works out simple interest for the months it is repaid over', () => {
    expect(loanInterest(12000, 10, 12)).toBe(1200);
    expect(loanInterest(12000, 10, 6)).toBe(600);
    expect(loanInterest(12000, 0, 6)).toBe(0);
    expect(interestPart(1100, 100, 1100)).toBe(100);
    expect(interestPart(550, 100, 1100)).toBe(50);
    expect(interestPart(500, 0, 500)).toBe(0);
  });

  it('uses the limit for the level, else the one for everyone', () => {
    const policy = { limits: [{ level: '', maxMonthsOfPay: 1 }, { level: 'Senior', maxMonthsOfPay: 3 }] };
    expect(limitFor(policy, 'senior')).toBe(3);
    expect(limitFor(policy, 'Junior')).toBe(1);
    expect(limitFor(policy, null)).toBe(1);
    expect(limitFor({ limits: [{ level: 'Lead', maxMonthsOfPay: 2 }] }, 'Junior')).toBe(0);
    expect(limitFor(LOAN_POLICY_DEFAULTS, 'anyone')).toBe(1);
  });

  it('never takes more than is left, nor anything when nothing is left', () => {
    expect(nextRecovery(3000, 9000)).toBe(3000);
    expect(nextRecovery(3000, 1200)).toBe(1200);
    expect(nextRecovery(3000, 0)).toBe(0);
    expect(nextRecovery(3000, -5)).toBe(0);
  });

  it('starts recovery the month after the payout', () => {
    expect(monthAfter(new Date('2026-03-15T00:00:00Z'))).toBe('2026-04');
    expect(monthAfter(new Date('2026-12-02T00:00:00Z'))).toBe('2027-01');
  });
});
