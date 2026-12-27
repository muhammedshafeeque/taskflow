import { alreadyExpired, convertTotals, coverageBucket, daysUntil, expiringWithin, licenseAnnualCost, sumByCurrency } from './assetMath';

describe('assetMath (AUT-206)', () => {
  const now = new Date('2026-12-27T00:00:00Z');

  it('normalises licence spend to a year from the billing period', () => {
    expect(licenseAnnualCost({ seatCost: 10, seatsTotal: 5, billingPeriod: 'monthly' })).toBe(600);
    expect(licenseAnnualCost({ seatCost: 10, seatsTotal: 5, billingPeriod: 'yearly' })).toBe(50);
    // Licences saved before the field existed were treated as yearly.
    expect(licenseAnnualCost({ seatCost: 10, seatsTotal: 5 })).toBe(50);
  });

  it('adds money per currency instead of mixing them', () => {
    const rows = [
      { c: 'USD', v: 100 },
      { c: 'inr', v: 5000 },
      { c: 'USD', v: 50.5 },
      { c: undefined, v: 10 },
      { c: 'EUR', v: 0 },
    ];
    expect(sumByCurrency(rows, (r) => r.v, (r) => r.c, 'INR')).toEqual([
      { currency: 'INR', amount: 5010 },
      { currency: 'USD', amount: 150.5 },
    ]);
  });

  it('converts totals to the base currency, or gives null and the missing currencies', () => {
    const rates: Record<string, number> = { USD: 80, INR: 1 };
    const convert = (n: number, from: string, to: string) => (rates[from] && rates[to] ? (n * rates[from]) / rates[to] : null);
    expect(convertTotals([{ currency: 'INR', amount: 1000 }, { currency: 'USD', amount: 10 }], 'INR', convert)).toEqual({ amount: 1800, missingRates: [] });
    expect(convertTotals([{ currency: 'INR', amount: 1000 }, { currency: 'GBP', amount: 10 }], 'INR', convert)).toEqual({ amount: null, missingRates: ['GBP'] });
  });

  it('filters expiring coverage to a window from today and skips retired items', () => {
    const f = expiringWithin('warrantyExpiry', 30, now) as { warrantyExpiry: { $gte: Date; $lte: Date }; status: unknown };
    expect(f.warrantyExpiry.$gte).toEqual(now);
    expect(f.warrantyExpiry.$lte).toEqual(new Date('2027-01-26T00:00:00Z'));
    expect(f.status).toEqual({ $nin: ['retired', 'disposed'] });
    expect(alreadyExpired('amcExpiry', now)).toEqual({ amcExpiry: { $lt: now }, status: { $nin: ['retired', 'disposed'] } });
  });

  it('puts coverage end dates into the 30 and 7 day reminder windows', () => {
    expect(coverageBucket(new Date('2027-01-20T00:00:00Z'), now)).toBe(30);
    expect(coverageBucket(new Date('2027-01-02T00:00:00Z'), now)).toBe(7);
    expect(coverageBucket(new Date('2027-03-01T00:00:00Z'), now)).toBeNull();
    expect(coverageBucket(new Date('2026-12-20T00:00:00Z'), now)).toBeNull();
    expect(daysUntil(new Date('2027-01-06T00:00:00Z'), now)).toBe(10);
    expect(daysUntil(new Date('2026-12-17T00:00:00Z'), now)).toBe(-10);
  });
});
