import { dayFromToday, daysText, suggestedExtension } from './probationFormat';

describe('probation labels (AUT-61)', () => {
  it('says when probation ends', () => {
    expect(daysText(null)).toBe('no end date');
    expect(daysText(0)).toBe('ends today');
    expect(daysText(1)).toBe('ends in 1 day');
    expect(daysText(12)).toBe('ends in 12 days');
    expect(daysText(-1)).toBe('ended 1 day ago');
    expect(daysText(-9)).toBe('ended 9 days ago');
  });

  it('suggests an extension a month after the later of the end date and today', () => {
    const now = new Date(2026, 11, 4);
    expect(dayFromToday(0, now)).toBe('2026-12-04');
    expect(suggestedExtension('2027-01-31T00:00:00.000Z', now)).toBe('2027-02-28');
    expect(suggestedExtension('2026-11-20T00:00:00.000Z', now)).toBe('2027-01-04');
    expect(suggestedExtension(null, now)).toBe('2027-01-04');
  });
});
