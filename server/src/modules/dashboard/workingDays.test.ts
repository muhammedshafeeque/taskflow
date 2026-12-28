import { addWorkingDays } from './workingDays';

const weekdays = (day: string) => ![0, 6].includes(new Date(`${day}T00:00:00Z`).getUTCDay());

describe('expected delivery counts working days (AUT-244)', () => {
  it('skips weekends', () => {
    // Friday 1 Jan 2027 + 1 working day = Monday 4 Jan.
    expect(addWorkingDays(new Date('2027-01-01T10:00:00Z'), 1, weekdays)).toBe('2027-01-04');
    expect(addWorkingDays(new Date('2027-01-01T10:00:00Z'), 5, weekdays)).toBe('2027-01-08');
  });
  it('skips holidays', () => {
    const off = new Set(['2027-01-04']);
    expect(addWorkingDays(new Date('2027-01-01T10:00:00Z'), 1, (d) => weekdays(d) && !off.has(d))).toBe('2027-01-05');
  });
  it('gives the start day for no work left', () => {
    expect(addWorkingDays(new Date('2027-01-01T10:00:00Z'), 0, weekdays)).toBe('2027-01-01');
  });
});
