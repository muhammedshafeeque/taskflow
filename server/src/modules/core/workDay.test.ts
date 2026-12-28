jest.mock('./models/coreCompanySettings.model', () => ({ CoreCompanySettings: {} }));
jest.mock('../hrms/models/hrmsPolicy.model', () => ({ HrmsSettings: {} }));
import { hoursPerDayFrom } from './workDay';

describe('hours in a working day (AUT-244)', () => {
  it('uses the company choice first', () => {
    expect(hoursPerDayFrom({ hoursPerDay: 7.5 }, { expectedWeeklyHours: 45 })).toBe(7.5);
  });
  it('else spreads HR weekly hours over the working days', () => {
    expect(hoursPerDayFrom(null, { expectedWeeklyHours: 45, weekendDays: [0, 6] })).toBe(9);
    expect(hoursPerDayFrom(null, { expectedWeeklyHours: 48, weekendDays: [5] })).toBe(8);
    expect(hoursPerDayFrom(null, { expectedWeeklyHours: 37.5 })).toBe(7.5);
  });
  it('else 8, as before', () => {
    expect(hoursPerDayFrom(null, null)).toBe(8);
    expect(hoursPerDayFrom({}, { expectedWeeklyHours: 40, weekendDays: [0, 6] })).toBe(8);
  });
});
