import { crashFree, errorKindOf, eventTime, isFatal, parseDevice } from './mobile.service';

describe('mobile crash reports (AUT-432)', () => {
  it('keeps crash and anr kinds and calls everything else unhandled', () => {
    expect(errorKindOf('crash')).toBe('crash');
    expect(errorKindOf('anr')).toBe('anr');
    expect(errorKindOf('fatal')).toBe('unhandled');
    expect(errorKindOf(undefined)).toBe('unhandled');
  });

  it('treats crashes, ANRs and reports marked fatal as ending the app', () => {
    expect(isFatal('crash', undefined)).toBe(true);
    expect(isFatal('anr', false)).toBe(true);
    expect(isFatal('unhandled', true)).toBe(true);
    expect(isFatal('unhandled', undefined)).toBe(false);
  });

  it('reads the device fields and drops the rest', () => {
    expect(parseDevice({ model: 'Pixel 7', os: 'Android', osVersion: '14', freeMemoryMb: 812.4, totalMemoryMb: -1, extra: 'x' })).toEqual({
      model: 'Pixel 7',
      os: 'android',
      osVersion: '14',
      freeMemoryMb: 812,
    });
    expect(parseDevice({})).toBeUndefined();
    expect(parseDevice('iPhone')).toBeUndefined();
  });

  it('uses the time a report happened unless it is too old or in the future', () => {
    const now = new Date('2027-01-10T12:00:00Z');
    expect(eventTime('2027-01-09T08:00:00Z', now).toISOString()).toBe('2027-01-09T08:00:00.000Z');
    expect(eventTime(Date.parse('2027-01-10T11:00:00Z'), now).toISOString()).toBe('2027-01-10T11:00:00.000Z');
    expect(eventTime('2026-12-01T00:00:00Z', now)).toBe(now);
    expect(eventTime('2027-01-11T00:00:00Z', now)).toBe(now);
    expect(eventTime('not a date', now)).toBe(now);
  });

  it('works out crash-free shares', () => {
    expect(crashFree(1, 200)).toBe(99.5);
    expect(crashFree(0, 10)).toBe(100);
    expect(crashFree(0, 0)).toBeNull();
  });
});
