import { kindFrom, minuteText, parseTimestamp, summarizeDay, wallClock, windowOf, zoneOr, zonedToUtc } from './punchTime';

const IST = 'Asia/Kolkata';
const NY = 'America/New_York';

describe('clock times (AUT-58)', () => {
  it('converts between instants and wall-clock time in a zone', () => {
    expect(wallClock(new Date('2026-12-01T03:35:00Z'), IST)).toEqual({ ymd: '2026-12-01', minutes: 9 * 60 + 5 });
    expect(zonedToUtc('2026-12-01', 9, 5, 0, IST).toISOString()).toBe('2026-12-01T03:35:00.000Z');
    // Across a daylight-saving change.
    expect(zonedToUtc('2026-07-01', 9, 0, 0, NY).toISOString()).toBe('2026-07-01T13:00:00.000Z');
    expect(zonedToUtc('2026-12-01', 9, 0, 0, NY).toISOString()).toBe('2026-12-01T14:00:00.000Z');
    expect(zoneOr('Not/AZone')).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
    expect(zoneOr(IST)).toBe(IST);
  });

  it('reads device timestamps in several formats', () => {
    const at = (s: string, o: 'DMY' | 'MDY' | 'YMD' = 'DMY') => parseTimestamp(s, o, IST)?.toISOString();
    expect(at('2026-12-01 09:05:00')).toBe('2026-12-01T03:35:00.000Z');
    expect(at('2026-12-01T09:05')).toBe('2026-12-01T03:35:00.000Z');
    expect(at('01/12/2026 09:05')).toBe('2026-12-01T03:35:00.000Z');
    expect(at('12/01/2026 09:05 AM', 'MDY')).toBe('2026-12-01T03:35:00.000Z');
    expect(at('01.12.2026 9:05 pm')).toBe('2026-12-01T15:35:00.000Z');
    expect(at('2026-12-01T09:05:00+05:30')).toBe('2026-12-01T03:35:00.000Z');
    expect(at('31/02/2026 09:00')).toBeUndefined();
    expect(at('yesterday')).toBeUndefined();
  });

  it('reads in/out from what devices write', () => {
    expect(['IN', 'Check-In', '0', 'C/In'].map(kindFrom)).toEqual(['in', 'in', 'in', 'in']);
    expect(['out', 'CheckOut', '1', 'O'].map(kindFrom)).toEqual(['out', 'out', 'out', 'out']);
    expect(kindFrom('')).toBe('auto');
  });

  it('sums paired time and flags late, early and missing punches', () => {
    const w = windowOf('09:00', '17:30');
    const s = summarizeDay(
      [
        { minute: 9 * 60 + 25, kind: 'auto' },
        { minute: 13 * 60, kind: 'auto' },
        { minute: 13 * 60 + 30, kind: 'auto' },
        { minute: 17 * 60, kind: 'auto' },
      ],
      w,
      10
    );
    expect(s).toMatchObject({ workedMinutes: 215 + 210, punchCount: 4, lateMinutes: 25, earlyMinutes: 30 });
    expect(s.flags.sort()).toEqual(['early', 'late']);
    // Within the grace period: no flags.
    expect(summarizeDay([{ minute: 9 * 60 + 8, kind: 'in' }, { minute: 17 * 60 + 25, kind: 'out' }], w, 10).flags).toEqual([]);
    // A forgotten clock-out, once the day is over; while it is going on, it is just open.
    expect(summarizeDay([{ minute: 540, kind: 'in' }], w, 10).flags).toEqual(['missing_out']);
    expect(summarizeDay([{ minute: 540, kind: 'in' }], w, 10, true).flags).toEqual([]);
    expect(summarizeDay([{ minute: 1000, kind: 'out' }], null, 10).flags).toEqual(['missing_in']);
    // Overnight shift: 22:00 to 06:00 the next day.
    const night = windowOf('22:00', '06:00')!;
    expect(night).toEqual({ start: 1320, end: 1800 });
    expect(summarizeDay([{ minute: 1320, kind: 'auto' }, { minute: 1800, kind: 'auto' }], night, 10)).toMatchObject({ workedMinutes: 480, flags: [] });
  });

  it('writes clock times, marking the next day', () => {
    expect(minuteText(545)).toBe('09:05');
    expect(minuteText(1560)).toBe('02:00 (+1)');
    expect(minuteText(null)).toBe('—');
  });
});
