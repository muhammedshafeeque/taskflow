import { ageingBucket } from './payablesExtra.service';

describe('ageingBucket (AUT-166)', () => {
  const asOf = new Date('2026-12-25T23:59:59Z');
  const daysAgo = (n: number) => new Date(asOf.getTime() - n * 86_400_000);
  it('puts bills in buckets by days past due', () => {
    expect(ageingBucket(new Date('2026-12-30'), asOf)).toBe('current');
    expect(ageingBucket(daysAgo(0.5), asOf)).toBe('current');
    expect(ageingBucket(daysAgo(1), asOf)).toBe('1-30');
    expect(ageingBucket(daysAgo(30), asOf)).toBe('1-30');
    expect(ageingBucket(daysAgo(31), asOf)).toBe('31-60');
    expect(ageingBucket(daysAgo(75), asOf)).toBe('61-90');
    expect(ageingBucket(daysAgo(91), asOf)).toBe('90+');
  });
});
