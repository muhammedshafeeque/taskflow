import { compensationText, hoursText, minutesFrom } from './overtimeFormat';
import type { HrmsOvertime } from '../../lib/api';

const base = { _id: 'o', employeeId: 'e', workDate: '2027-01-04', dayKind: 'working', minutes: 150, reason: 'x', status: 'approved' } as const;

describe('overtime formatting (AUT-57)', () => {
  it('reads hours as decimals or h:mm', () => {
    expect(minutesFrom('2.5')).toBe(150);
    expect(minutesFrom('2:30')).toBe(150);
    expect(minutesFrom(' 1 ')).toBe(60);
    expect(minutesFrom('abc')).toBeNaN();
    expect(minutesFrom('')).toBeNaN();
  });
  it('writes hours', () => {
    expect(hoursText(150)).toBe('2h 30m');
    expect(hoursText(120)).toBe('2h');
    expect(hoursText(45)).toBe('45m');
  });
  it('says how it is compensated', () => {
    expect(compensationText({ ...base, compensation: 'pay', rate: 1.5, payrollRunId: { _id: 'r', period: '2027-01', status: 'draft' } } as HrmsOvertime)).toBe('Pay at 1.5× · in 2027-01 payroll');
    expect(compensationText({ ...base, compensation: 'comp_off', compOffDays: 0.5 } as HrmsOvertime)).toBe('0.5 comp-off days');
    expect(compensationText({ ...base, compensation: 'pay', status: 'paid', amount: 375, currency: 'USD' } as HrmsOvertime)).toMatch(/Paid .*375/);
  });
});
