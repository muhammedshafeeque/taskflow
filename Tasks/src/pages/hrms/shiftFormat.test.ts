import { addDays, cellText, minutesBetween, mondayOf, timeRange, workingDaysLabel } from './shiftFormat';
import type { HrmsShift } from '../../lib/api';

const night = { _id: 's1', name: 'Night', startTime: '22:00', endTime: '06:00', breakMinutes: 30, crossesMidnight: true, workingDays: [1, 2, 3], active: true, minutes: 450 } as HrmsShift;

describe('shift formatting (AUT-56)', () => {
  it('finds the Monday of a week and moves by days', () => {
    expect(mondayOf('2027-01-07')).toBe('2027-01-04');
    expect(mondayOf('2027-01-10')).toBe('2027-01-04');
    expect(mondayOf('2027-01-04')).toBe('2027-01-04');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });

  it('measures shifts across midnight', () => {
    expect(minutesBetween('22:00', '06:00')).toBe(480);
    expect(minutesBetween('09:00', '17:30')).toBe(510);
    expect(timeRange(night)).toBe('22:00–06:00 (+1)');
  });

  it('names working days as ranges where it can', () => {
    expect(workingDaysLabel([1, 2, 3, 4, 5])).toBe('Mon–Fri');
    expect(workingDaysLabel([0, 1, 2, 3, 4])).toBe('Sun–Thu');
    expect(workingDaysLabel([6, 0])).toBe('Sat, Sun');
    expect(workingDaysLabel([1, 3, 5])).toBe('Mon, Wed, Fri');
    expect(workingDaysLabel([0, 1, 2, 3, 4, 5, 6])).toBe('Every day');
  });

  it('describes roster cells', () => {
    expect(cellText({ date: '2027-01-04', shiftId: 's1', source: 'team', assignmentId: 'a', off: false }, night)).toBe('Night 22:00–06:00 (+1) · via team');
    expect(cellText({ date: '2027-01-09', shiftId: null, source: 'company', assignmentId: null, off: true }, undefined)).toBe('Off (company weekend)');
    expect(cellText({ date: '2027-01-05', shiftId: 's1', source: 'person', assignmentId: 'a', off: false, holiday: 'New Year' }, night)).toBe('Holiday: New Year');
  });
});
