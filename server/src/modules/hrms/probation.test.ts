import { daysLeft, probationEndFor, probationState } from './probation';

const d = (s: string) => new Date(`${s}T00:00:00Z`);
const iso = (x: Date | null) => (x ? x.toISOString().slice(0, 10) : null);

describe('probation dates (AUT-61)', () => {
  it('ends the same day of the month, months later, or the last day of a shorter month', () => {
    expect(iso(probationEndFor(d('2026-01-15'), 6))).toBe('2026-07-15');
    expect(iso(probationEndFor(d('2026-08-31'), 6))).toBe('2027-02-28');
    expect(iso(probationEndFor(d('2027-08-31'), 6))).toBe('2028-02-29');
    expect(iso(probationEndFor(d('2026-11-30'), 3))).toBe('2027-02-28');
    expect(iso(probationEndFor(new Date('2026-03-10T18:30:00Z'), 1))).toBe('2026-04-10');
  });

  it('has no end date when the length is 0', () => {
    expect(probationEndFor(d('2026-01-15'), 0)).toBeNull();
  });

  it('is due soon inside the reminder window, through the last day, and overdue after it', () => {
    const today = d('2026-12-04');
    expect(daysLeft(d('2026-12-04'), today)).toBe(0);
    expect(probationState(d('2026-12-31'), today, 14)).toBe('on_track');
    expect(probationState(d('2026-12-18'), today, 14)).toBe('due_soon');
    expect(probationState(d('2026-12-04'), today, 14)).toBe('due_soon');
    expect(probationState(d('2026-12-03'), today, 14)).toBe('overdue');
    expect(probationState(null, today, 14)).toBe('no_date');
    expect(probationState(d('2026-12-05'), today, 0)).toBe('on_track');
  });
});
