import { baseLines, exchangeDifference, rateLookup, rateToBase } from './ledgerFx';

describe('ledger base currency (AUT-157)', () => {
  const lookup = rateLookup([
    { currencyCode: 'INR', rateToUsd: 0.012, effectiveFrom: '2026-01-01' },
    { currencyCode: 'INR', rateToUsd: 0.0125, effectiveFrom: '2026-06-01' },
    { currencyCode: 'EUR', rateToUsd: 1.1, effectiveFrom: '2026-01-01' },
  ]);

  it('uses the latest rate on or before the day, and none before the first rate', () => {
    expect(lookup('INR', new Date('2026-05-31'))).toBe(0.012);
    expect(lookup('INR', new Date('2026-06-01'))).toBe(0.0125);
    expect(lookup('INR', new Date('2025-12-31'))).toBeNull();
    expect(lookup('USD', new Date('2000-01-01'))).toBe(1);
    expect(lookup('GBP', new Date('2026-06-01'))).toBeNull();
  });

  it('converts any two currencies through USD', () => {
    // 1 USD = 1 / 0.0125 = 80 INR in June.
    expect(rateToBase(lookup, 'USD', 'INR', new Date('2026-07-01'))).toBe(80);
    expect(rateToBase(lookup, 'EUR', 'INR', new Date('2026-07-01'))).toBe(88);
    expect(rateToBase(lookup, 'INR', 'INR', new Date('2020-01-01'))).toBe(1);
    expect(rateToBase(lookup, 'GBP', 'INR', new Date('2026-07-01'))).toBeNull();
  });

  it('keeps base debits equal to base credits after rounding', () => {
    const out = baseLines([{ debit: 0.333 }, { debit: 0.333 }, { debit: 0.334 }, { credit: 1 }], 3.3333);
    const dr = out.reduce((s, l) => s + l.baseDebit, 0);
    const cr = out.reduce((s, l) => s + l.baseCredit, 0);
    expect(Math.round(dr * 100)).toBe(Math.round(cr * 100));
  });

  it('works out realised gains and losses on receivables and payables', () => {
    // Invoice for 100 USD booked at 80 (8,000 INR), paid when the rate is 82: the payment took 8,200 off.
    expect(exchangeDifference('credit', 8200, 8000)).toEqual({ controlAdjustment: 'debit', amount: 200, gain: true });
    // Paid at 78: only 7,800 came off.
    expect(exchangeDifference('credit', 7800, 8000)).toEqual({ controlAdjustment: 'credit', amount: 200, gain: false });
    // Bill for 100 USD booked at 80, paid at 82: it cost more.
    expect(exchangeDifference('debit', 8200, 8000)).toEqual({ controlAdjustment: 'credit', amount: 200, gain: false });
    expect(exchangeDifference('debit', 7800, 8000)).toEqual({ controlAdjustment: 'debit', amount: 200, gain: true });
    expect(exchangeDifference('credit', 8000, 8000)).toBeNull();
  });
});
