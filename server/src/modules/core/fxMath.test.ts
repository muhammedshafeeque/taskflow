import { ageInDays, convertWith, rateToBaseFrom, ratesFromUnitsPerBase } from './fxMath';

const d = (s: string) => new Date(`${s}T00:00:00Z`);

describe('exchange rates against the base currency (AUT-194)', () => {
  it('uses the rate in force on the day, against the base', () => {
    const r = rateToBaseFrom([
      { currencyCode: 'USD', rate: 83, baseCurrencyCode: 'INR', effectiveFrom: d('2026-01-01') },
      { currencyCode: 'USD', rate: 85, baseCurrencyCode: 'INR', effectiveFrom: d('2026-06-01') },
      { currencyCode: 'EUR', rate: 90, baseCurrencyCode: 'INR', effectiveFrom: d('2026-01-01') },
    ], 'INR');
    expect(r('INR')).toBe(1);
    expect(r('USD', d('2026-03-01'))).toBe(83);
    expect(r('USD', d('2026-07-01'))).toBe(85);
    expect(r('USD', d('2025-12-31'))).toBeNull();
    expect(r('GBP', d('2026-07-01'))).toBeNull();
    expect(convertWith(r, 100, 'EUR', 'USD', d('2026-03-01'))).toBeCloseTo((100 * 90) / 83, 8);
    expect(convertWith(r, 100, 'EUR', 'EUR')).toBe(100);
  });

  it('still converts rows saved as rate to USD before the change', () => {
    // Old rows: 1 EUR = 1.1 USD, 1 INR = 0.012 USD. The workspace's base is INR.
    const r = rateToBaseFrom([
      { currencyCode: 'EUR', rateToUsd: 1.1, effectiveFrom: d('2026-01-01') },
      { currencyCode: 'INR', rateToUsd: 0.012, effectiveFrom: d('2026-01-01') },
    ], 'INR');
    expect(r('EUR', d('2026-02-01'))).toBeCloseTo(1.1 / 0.012, 6);
    expect(r('USD', d('2026-02-01'))).toBeCloseTo(1 / 0.012, 6);
    // With USD as the base, old rows read as they always did.
    expect(rateToBaseFrom([{ currencyCode: 'EUR', rateToUsd: 1.1, effectiveFrom: d('2026-01-01') }], 'USD')('EUR', d('2026-02-01'))).toBe(1.1);
  });

  it('turns provider figures into rates to the base and counts how old a rate is', () => {
    const m = ratesFromUnitsPerBase({ INR: 1, USD: 0.0125, EUR: 0, BAD: Number.NaN }, 'INR');
    expect([...m.entries()]).toEqual([['USD', 80]]);
    expect(ageInDays(d('2026-01-01'), d('2026-01-09'))).toBe(8);
  });
});
