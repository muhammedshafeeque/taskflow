import { recoveredText, requestProblem, termsText } from './loanFormat';

const loan = { totalRepayable: 9000, instalments: 3, instalmentAmount: 3000, interest: 0, interestRate: 0, currency: 'USD', balance: 3000, recoveries: [] as never[] };

describe('advance and loan formatting (AUT-187)', () => {
  it('describes the terms', () => {
    expect(termsText(loan)).toBe('$9,000.00 over 3 instalments of $3,000.00');
    expect(termsText({ ...loan, instalments: 1, interest: 120, interestRate: 12 })).toContain('with $120.00 interest at 12% a year');
  });
  it('says what was repaid and what a draft holds', () => {
    const recoveries = [
      { period: '2026-02', amount: 3000, interest: 0, status: 'recovered' as const, at: '' },
      { period: '2026-03', amount: 3000, interest: 0, status: 'recovered' as const, at: '' },
      { period: '2026-04', amount: 3000, interest: 0, status: 'held' as const, at: '' },
    ];
    expect(recoveredText({ ...loan, recoveries })).toBe('$6,000.00 repaid in 2 payrolls, $3,000.00 in a draft payroll');
  });
  it('checks a request before it is sent', () => {
    const ok = { amount: '500', instalments: '2', reason: 'Rent' };
    expect(requestProblem(ok)).toBeNull();
    expect(requestProblem({ ...ok, amount: '0' })).toBe('Enter an amount');
    expect(requestProblem({ ...ok, instalments: '1.5' })).toMatch(/whole number/);
    expect(requestProblem(ok, { instalments: 1, available: 1000 })).toBe('At most 1 instalments');
    expect(requestProblem(ok, { instalments: 12, available: 100 })).toBe('You can ask for up to 100');
    expect(requestProblem({ ...ok, reason: ' ' })).toBe('Say what it is for');
  });
});
