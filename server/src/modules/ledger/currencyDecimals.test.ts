import { validateLines } from './ledger.service';
import { baseLines, exchangeDifference } from './ledgerFx';
import { bankAmountOf, billTotals, parseStatementCsv } from './payables.service';
import { poTotals } from '../procurement/procurement.service';
import { settlementTotals, encashmentAmount } from '../hrms/settlement';
import { instalmentPlan, interestPart, loanInterest, nextRecovery } from '../hrms/loans';
import { chargeThrough, disposalGain, monthCharge, type ClassRule } from '../assets/depreciation/depreciationMath';

// AUT-359: the books, payments, bills, settlement, loans, purchase orders and depreciation round in each currency's own
// decimal places: 3 for KWD (fils), 0 for JPY, 2 for most, and 2 when no currency is given, as before.
describe('amounts in each currency’s decimal places (AUT-359)', () => {
  it('balances a journal to the fils in KWD and refuses a fils off', () => {
    expect(() => validateLines([{ accountId: 'a', debit: 10.629 }, { accountId: 'b', credit: 10.129 }, { accountId: 'c', credit: 0.5 }], 'KWD')).not.toThrow();
    expect(() => validateLines([{ accountId: 'a', debit: 10.629 }, { accountId: 'b', credit: 10.63 }], 'KWD')).toThrow(/must equal/);
    // In USD the same lines round to cents, so they balance as before.
    expect(() => validateLines([{ accountId: 'a', debit: 10.629 }, { accountId: 'b', credit: 10.63 }], 'USD')).not.toThrow();
    expect(() => validateLines([{ accountId: 'a', debit: 10.629 }, { accountId: 'b', credit: 10.63 }])).not.toThrow();
  });

  it('works base amounts out in the base currency’s places', () => {
    expect(baseLines([{ debit: 100 }, { credit: 100 }], 0.30712, 'KWD')).toEqual([
      { baseDebit: 30.712, baseCredit: 0 },
      { baseDebit: 0, baseCredit: 30.712 },
    ]);
    expect(baseLines([{ debit: 10.5 }, { credit: 10.5 }], 151.37, 'JPY')).toEqual([
      { baseDebit: 1589, baseCredit: 0 },
      { baseDebit: 0, baseCredit: 1589 },
    ]);
    expect(baseLines([{ debit: 100 }, { credit: 100 }], 0.30712, 'USD')[0].baseDebit).toBe(30.71);
    expect(exchangeDifference('debit', 30.715, 30.712, 'KWD')).toEqual({ controlAdjustment: 'credit', amount: 0.003, gain: false });
    expect(exchangeDifference('debit', 1589.4, 1589.2, 'JPY')).toBeNull();
  });

  it('adds up a bill and a purchase order in fils and in whole yen', () => {
    const kwd = billTotals([{ quantity: 1, unitPrice: 10.123, taxRate: 5, amount: 10.629 }], 'KWD');
    expect(kwd).toEqual({ subtotal: 10.123, taxTotal: 0.506, total: 10.629 });
    expect(poTotals([{ amount: 10.123 }], 5, 'KWD')).toEqual({ subtotal: 10.123, taxTotal: 0.506, total: 10.629 });
    expect(poTotals([{ amount: 1000 }], 8.5, 'JPY')).toEqual({ subtotal: 1000, taxTotal: 85, total: 1085 });
    expect(poTotals([{ amount: 10.12 }], 5, 'USD')).toEqual({ subtotal: 10.12, taxTotal: 0.51, total: 10.63 });
  });

  it('reads a bank statement and what entries put through the bank in the bank’s currency', () => {
    const rows = parseStatementCsv('date,description,amount\n2026-12-01,Customer KWD,10.629\n2026-12-02,Fee,-0.2504', 'KWD');
    expect(rows.map((r) => r.amount)).toEqual([10.629, -0.25]);
    expect(bankAmountOf([{ lines: [{ accountId: 'bank', debit: 10.629 }, { accountId: 'ar', credit: 10.629 }] }], 'bank', 'KWD')).toBe(10.629);
    expect(bankAmountOf([{ lines: [{ accountId: 'bank', debit: 10.629 }] }], 'bank')).toBe(10.63);
  });

  it('settles a leaver, and splits a loan, in the employee’s currency', () => {
    expect(encashmentAmount(10, 1000, 30, 'KWD')).toBe(333.333);
    expect(encashmentAmount(10, 100000, 30, 'JPY')).toBe(33333);
    expect(settlementTotals([{ key: 'a', name: 'A', amount: 0.125, kind: 'earning', source: 'manual' }, { key: 'b', name: 'B', amount: 0.001, kind: 'deduction', source: 'manual' }], 'KWD')).toEqual({ earnings: 0.125, deductions: 0.001, net: 0.124 });
    expect(instalmentPlan(1000, 3, 'KWD')).toEqual([333.333, 333.333, 333.334]);
    expect(instalmentPlan(1000, 3, 'JPY')).toEqual([333, 333, 334]);
    expect(instalmentPlan(1000, 3)).toEqual([333.33, 333.33, 333.34]);
    expect(loanInterest(1000, 10, 7, 'KWD')).toBe(58.333);
    expect(loanInterest(10000, 10, 7, 'JPY')).toBe(583);
    expect(interestPart(333.333, 58.333, 1058.333, 'KWD')).toBe(18.373);
    expect(nextRecovery(333.3333, 1000, 'KWD')).toBe(333.333);
  });

  it('depreciates an asset in its currency’s places', () => {
    const rule: ClassRule = { method: 'straight_line', usefulLifeMonths: 36, salvagePercent: 0 } as ClassRule;
    expect(monthCharge(1000, rule, 0, 0, 'KWD')).toBe(27.778);
    expect(monthCharge(100000, rule, 0, 0, 'JPY')).toBe(2778);
    expect(chargeThrough({ cost: 1000, capitalisedMonth: '2026-01', accumulated: 0 }, rule, '2026-03', 'KWD')).toMatchObject({ amount: 83.334, months: 3, accumulatedAfter: 83.334 });
    expect(disposalGain(1000, 83.334, 900.5, 'KWD')).toBe(-16.166);
  });
});
