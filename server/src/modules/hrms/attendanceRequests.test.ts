import { minutesBetween, wfhDaysByMonth } from './attendanceRequests.service';

describe('attendance requests (AUT-183)', () => {
  it('works out the time between in and out', () => {
    expect(minutesBetween('09:00', '17:30')).toBe(510);
    expect(minutesBetween('09:00', '')).toBeNull();
    expect(minutesBetween('', '17:30')).toBeNull();
    expect(minutesBetween('18:00', '09:00')).toBe(-540);
  });
  it('counts work-from-home days by month', () => {
    const d = (s: string) => new Date(`${s}T00:00:00Z`);
    expect([...wfhDaysByMonth([d('2027-01-29'), d('2027-01-30'), d('2027-02-01')])]).toEqual([['2027-01', 2], ['2027-02', 1]]);
    expect(wfhDaysByMonth([]).size).toBe(0);
  });
});
