import { dayMeaning, formatMinutes, parseDuration } from './workDuration';

describe('work durations follow the working day (AUT-244)', () => {
  it.each([
    [8, 480],
    [7.5, 450],
    [9, 540],
  ])('with a %s hour day, 1d is %s minutes and shows as 1d', (hours, minutes) => {
    expect(parseDuration('1d', hours)).toBe(minutes);
    expect(formatMinutes(minutes, hours)).toBe('1d');
  });

  it('reads and writes mixed durations', () => {
    expect(parseDuration('1d 2h 30m', 7.5)).toBe(450 + 150);
    expect(formatMinutes(450 + 150, 7.5)).toBe('1d 2h 30m');
    expect(formatMinutes(600, 9)).toBe('1d 1h');
    expect(formatMinutes(600)).toBe('1d 2h');
  });

  it('keeps 8 hours when the day is unset or not a real length', () => {
    expect(parseDuration('1d')).toBe(480);
    expect(parseDuration('1d', 0)).toBe(480);
    expect(parseDuration('nonsense', 8)).toBeNull();
  });

  it('explains what a day means', () => {
    expect(dayMeaning(7.5)).toBe('1d = 7h 30m');
    expect(dayMeaning(9)).toBe('1d = 9h');
  });
});
