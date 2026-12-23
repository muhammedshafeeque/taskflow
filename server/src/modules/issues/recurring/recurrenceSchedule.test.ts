import { nextOccurrence, parseCron, ruleProblem, zonedToUtc } from './recurrenceSchedule';

const day = (s: string) => new Date(`${s}T00:00:00.000Z`).getTime();
const iso = (t: number | null) => (t == null ? null : new Date(t).toISOString());

describe('recurring issue schedule (AUT-129)', () => {
  it('converts wall-clock time in a time zone', () => {
    expect(iso(zonedToUtc(2026, 11, 23, 9, 0, 'Asia/Kolkata'))).toBe('2026-12-23T03:30:00.000Z');
    expect(iso(zonedToUtc(2026, 6, 1, 9, 0, 'America/New_York'))).toBe('2026-07-01T13:00:00.000Z');
    expect(iso(zonedToUtc(2026, 0, 15, 9, 0, 'America/New_York'))).toBe('2026-01-15T14:00:00.000Z');
  });

  it('runs daily every N days from the start', () => {
    const rule = { frequency: 'daily' as const, interval: 2, time: '09:00', timeZone: 'UTC' };
    expect(iso(nextOccurrence(rule, day('2026-12-01'), day('2026-12-01')))).toBe('2026-12-01T09:00:00.000Z');
    expect(iso(nextOccurrence(rule, day('2026-12-01'), Date.parse('2026-12-01T09:00:00Z')))).toBe('2026-12-03T09:00:00.000Z');
  });

  it('runs weekly on chosen weekdays every N weeks', () => {
    // 2026-12-07 is a Monday.
    const rule = { frequency: 'weekly' as const, interval: 2, weekdays: [1, 4], time: '10:30', timeZone: 'Asia/Kolkata' };
    const start = day('2026-12-07');
    const a = nextOccurrence(rule, start, day('2026-12-06'));
    expect(iso(a)).toBe('2026-12-07T05:00:00.000Z');
    const b = nextOccurrence(rule, start, a!);
    expect(iso(b)).toBe('2026-12-10T05:00:00.000Z');
    // The next week is skipped.
    expect(iso(nextOccurrence(rule, start, b!))).toBe('2026-12-21T05:00:00.000Z');
  });

  it('runs monthly on a day, using the last day of shorter months', () => {
    const rule = { frequency: 'monthly' as const, monthDay: 31, time: '08:00', timeZone: 'UTC' };
    const start = day('2027-01-01');
    const jan = nextOccurrence(rule, start, start);
    expect(iso(jan)).toBe('2027-01-31T08:00:00.000Z');
    expect(iso(nextOccurrence(rule, start, jan!))).toBe('2027-02-28T08:00:00.000Z');
    const quarterly = { frequency: 'monthly' as const, interval: 3, monthDay: 1, time: '08:00', timeZone: 'UTC' };
    expect(iso(nextOccurrence(quarterly, start, Date.parse('2027-01-01T08:00:00Z')))).toBe('2027-04-01T08:00:00.000Z');
  });

  it('runs on a cron rule', () => {
    expect(parseCron('0 9 * * 1-5')).not.toBeNull();
    expect(parseCron('61 9 * * *')).toBeNull();
    expect(parseCron('0 9 * *')).toBeNull();
    // Weekdays at 09:00 and 17:30 → 09:00, 17:30 on Friday 2026-12-25, then Monday.
    const rule = { frequency: 'cron' as const, cron: '0,30 9,17 * * 1-5', timeZone: 'UTC' };
    const start = day('2026-12-01');
    expect(iso(nextOccurrence(rule, start, Date.parse('2026-12-25T09:10:00Z')))).toBe('2026-12-25T09:30:00.000Z');
    expect(iso(nextOccurrence(rule, start, Date.parse('2026-12-25T17:30:00Z')))).toBe('2026-12-28T09:00:00.000Z');
    // Day of month and weekday both set: either one matches.
    const either = { frequency: 'cron' as const, cron: '0 6 1 * 0', timeZone: 'UTC' };
    expect(iso(nextOccurrence(either, start, Date.parse('2026-12-02T00:00:00Z')))).toBe('2026-12-06T06:00:00.000Z');
    expect(iso(nextOccurrence({ frequency: 'cron', cron: '*/15 * * * *', timeZone: 'UTC' }, start, Date.parse('2026-12-02T10:07:00Z')))).toBe('2026-12-02T10:15:00.000Z');
  });

  it('explains a bad rule', () => {
    expect(ruleProblem({ frequency: 'daily', time: '9am' })).toMatch(/HH:MM/);
    expect(ruleProblem({ frequency: 'cron', cron: 'nope' })).toMatch(/5-part/);
    expect(ruleProblem({ frequency: 'daily', timeZone: 'Mars/Base' })).toMatch(/time zone/);
    expect(ruleProblem({ frequency: 'weekly', weekdays: [9] })).toMatch(/Weekdays/);
    expect(ruleProblem({ frequency: 'monthly', monthDay: 15, time: '07:00' })).toBeNull();
  });
});
