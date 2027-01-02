import { clampMinutes, lastEndedAt, nextOccurrence, normalizeMaintenance, occurrenceAt, windowCovers } from './maintenance.service';

const at = (s: string) => new Date(s);

describe('maintenance windows (AUT-433)', () => {
  const once = { startsAt: at('2027-01-05T10:00:00Z'), endsAt: at('2027-01-05T11:00:00Z'), repeat: 'none' };
  const nightly = { startsAt: at('2027-01-05T22:00:00Z'), endsAt: at('2027-01-05T23:00:00Z'), repeat: 'daily' };

  it('knows when a one-off window is open', () => {
    expect(occurrenceAt(once, at('2027-01-05T09:59:00Z'))).toBeNull();
    expect(occurrenceAt(once, at('2027-01-05T10:30:00Z'))?.end.toISOString()).toBe('2027-01-05T11:00:00.000Z');
    expect(occurrenceAt(once, at('2027-01-05T11:00:00Z'))).toBeNull();
    expect(nextOccurrence(once, at('2027-01-05T08:00:00Z'))?.start.toISOString()).toBe('2027-01-05T10:00:00.000Z');
    expect(nextOccurrence(once, at('2027-01-05T12:00:00Z'))).toBeNull();
    expect(lastEndedAt(once, at('2027-01-05T10:30:00Z'))).toBeNull();
    expect(lastEndedAt(once, at('2027-01-05T12:00:00Z'))?.toISOString()).toBe('2027-01-05T11:00:00.000Z');
  });

  it('repeats daily, until its end, skipping an occurrence that was ended early', () => {
    expect(occurrenceAt(nightly, at('2027-01-08T22:30:00Z'))?.start.toISOString()).toBe('2027-01-08T22:00:00.000Z');
    expect(occurrenceAt(nightly, at('2027-01-08T21:30:00Z'))).toBeNull();
    expect(nextOccurrence(nightly, at('2027-01-08T23:30:00Z'))?.start.toISOString()).toBe('2027-01-09T22:00:00.000Z');
    expect(lastEndedAt(nightly, at('2027-01-09T10:00:00Z'))?.toISOString()).toBe('2027-01-08T23:00:00.000Z');
    const until = { ...nightly, repeatUntil: at('2027-01-07T00:00:00Z') };
    expect(occurrenceAt(until, at('2027-01-06T22:30:00Z'))).not.toBeNull();
    expect(occurrenceAt(until, at('2027-01-07T22:30:00Z'))).toBeNull();
    expect(lastEndedAt(until, at('2027-01-20T00:00:00Z'))?.toISOString()).toBe('2027-01-06T23:00:00.000Z');
    const skipped = { ...nightly, skippedStarts: [at('2027-01-08T22:00:00Z')] };
    expect(occurrenceAt(skipped, at('2027-01-08T22:30:00Z'))).toBeNull();
    expect(nextOccurrence(skipped, at('2027-01-08T22:30:00Z'))?.start.toISOString()).toBe('2027-01-09T22:00:00.000Z');
  });

  it('covers the whole project, or only its environment, app or check', () => {
    expect(windowCovers({ ...once }, { appId: 'a1' })).toBe(true);
    expect(windowCovers({ ...once, environmentId: 'e1' }, { environmentId: 'e1', appId: 'a1' })).toBe(true);
    expect(windowCovers({ ...once, environmentId: 'e1' }, { environmentId: 'e2' })).toBe(false);
    expect(windowCovers({ ...once, appId: 'a1' }, { environmentId: 'e1' })).toBe(false);
    expect(windowCovers({ ...once, checkId: 'c1' }, { checkId: 'c1' })).toBe(true);
    expect(windowCovers({ ...once, checkId: 'c1' }, { appId: 'a1' })).toBe(false);
  });

  it('reads a window from a start and minutes, and refuses bad ones', () => {
    const now = at('2027-01-05T10:00:00Z');
    const w = normalizeMaintenance({ reason: 'Deploy', minutes: 15 }, now);
    expect(w.endsAt.toISOString()).toBe('2027-01-05T10:15:00.000Z');
    expect(w.showOnStatusPage).toBe(true);
    expect(() => normalizeMaintenance({ minutes: 15 }, now)).toThrow(/what the maintenance is for/);
    expect(() => normalizeMaintenance({ reason: 'x', startsAt: '2027-01-05T10:00:00Z', endsAt: '2027-01-05T09:00:00Z' }, now)).toThrow(/end after/);
    expect(() => normalizeMaintenance({ reason: 'x', minutes: 25 * 60, repeat: 'daily' }, now)).toThrow(/shorter than a day/);
    expect(clampMinutes(0)).toBe(1);
    expect(clampMinutes('abc')).toBe(30);
    expect(clampMinutes(99999)).toBe(7 * 24 * 60);
  });
});
