import { datesText, draftProblem, requestText } from './attendanceRequestFormat';

const ok = { kind: 'correction' as const, date: '2027-01-05', from: '', to: '', inTime: '', outTime: '', reason: 'Missed punch' };

describe('attendance request formatting (AUT-183)', () => {
  it('describes what was asked for', () => {
    expect(requestText({ kind: 'wfh', status: 'remote' })).toBe('Work from home');
    expect(requestText({ kind: 'correction', status: 'half_day' })).toBe('Correct to half day');
    expect(requestText({ kind: 'correction', status: 'present', inTime: '09:00', outTime: '17:30' })).toBe('Correct to present, 09:00–17:30');
  });
  it('shows one day or a range', () => {
    expect(datesText([])).toBe('—');
    expect(datesText(['2027-01-05T00:00:00Z', '2027-01-06T00:00:00Z'])).toMatch(/\(2 days\)$/);
  });
  it('checks the form', () => {
    expect(draftProblem(ok)).toBeNull();
    expect(draftProblem({ ...ok, date: '' })).toBe('Choose the day');
    expect(draftProblem({ ...ok, inTime: '18:00', outTime: '09:00' })).toMatch(/out time/);
    expect(draftProblem({ ...ok, kind: 'wfh', from: '2027-01-10', to: '2027-01-09' })).toMatch(/last day/);
    expect(draftProblem({ ...ok, reason: 'x' })).toBe('Say why');
  });
});
