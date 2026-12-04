import { audienceText, statusDateText, validityText } from './trainingFormat';

describe('training labels (AUT-64)', () => {
  it('describes who a training is for', () => {
    expect(audienceText({ everyone: true, teamIds: ['t'], levels: [], departments: [], employeeIds: [] })).toBe('Everyone');
    expect(audienceText({ everyone: false, teamIds: ['a', 'b'], levels: ['Lead'], departments: ['Engineering'], employeeIds: ['p'] })).toBe('Engineering · Lead · 2 teams · 1 person');
    expect(audienceText({ everyone: false, teamIds: [], levels: [], departments: [], employeeIds: [] })).toBe('Nobody yet');
  });

  it('describes validity and status dates', () => {
    expect(validityText(0)).toBe('does not expire');
    expect(validityText(12)).toBe('valid 12 months');
    expect(statusDateText('overdue', '2026-11-30T00:00:00.000Z')).toBe('was due 2026-11-30');
    expect(statusDateText('done', null)).toBe('no expiry');
  });
});
