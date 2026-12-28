import { DATE_FORMATS, defaultDateFormatFor, formatDateAs } from './regional';

// AUT-214: dates on server-made documents and emails, and the format a workspace starts with.
describe('formatDateAs', () => {
  const day = new Date('2026-12-14T00:00:00Z');
  it.each([
    ['DD/MM/YYYY', '14/12/2026'],
    ['MM/DD/YYYY', '12/14/2026'],
    ['YYYY-MM-DD', '2026-12-14'],
    ['DD-MMM-YYYY', '14-Dec-2026'],
    ['DD.MM.YYYY', '14.12.2026'],
    ['D MMM YYYY', '14 Dec 2026'],
  ])('%s writes %s', (format, expected) => {
    expect(formatDateAs(day, format)).toBe(expected);
  });
  it('reads calendar days in UTC, so no time zone moves the day', () => {
    expect(formatDateAs('2026-01-05T00:00:00.000Z', 'DD/MM/YYYY')).toBe('05/01/2026');
    expect(formatDateAs('2026-01-05T23:30:00.000Z', 'DD/MM/YYYY')).toBe('05/01/2026');
  });
  it('writes nothing for no date or a bad one, and day first for an unknown format', () => {
    expect(formatDateAs(null, 'DD/MM/YYYY')).toBe('');
    expect(formatDateAs('not a date', 'DD/MM/YYYY')).toBe('');
    expect(formatDateAs(day, 'whatever')).toBe('14/12/2026');
  });
  it('offers the four formats the ticket names', () => {
    expect(DATE_FORMATS).toEqual(expect.arrayContaining(['DD/MM/YYYY', 'MM/DD/YYYY', 'YYYY-MM-DD', 'DD-MMM-YYYY']));
  });
});

describe('defaultDateFormatFor', () => {
  it.each([
    ['India', 'DD/MM/YYYY'],
    ['IN', 'DD/MM/YYYY'],
    ['United Arab Emirates', 'DD/MM/YYYY'],
    ['United States', 'MM/DD/YYYY'],
    ['US', 'MM/DD/YYYY'],
    ['Japan', 'YYYY-MM-DD'],
    ['', 'DD/MM/YYYY'],
    [undefined, 'DD/MM/YYYY'],
  ])('%p starts with %s', (country, expected) => {
    expect(defaultDateFormatFor(country)).toBe(expected);
  });
});

describe('formatNumberAs (AUT-251)', () => {
  const { formatNumberAs } = require('./regional') as typeof import('./regional');
  it('writes numbers in each format', () => {
    expect(formatNumberAs(1234567, '1,234,567.89')).toBe('1,234,567.00');
    expect(formatNumberAs(1234567, '12,34,567.89')).toBe('12,34,567.00');
    expect(formatNumberAs(1234567.891, '1.234.567,89')).toBe('1.234.567,89');
    expect(formatNumberAs(1234567.5, '1 234 567,89')).toBe('1 234 567,50');
    expect(formatNumberAs(1234567, "1'234'567.89")).toBe("1'234'567.00");
    expect(formatNumberAs(999, '12,34,567.89')).toBe('999.00');
    expect(formatNumberAs(-1500.5, '1,234,567.89')).toBe('-1,500.50');
    expect(formatNumberAs(123456789, '12,34,567.89')).toBe('12,34,56,789.00');
    expect(formatNumberAs(-0.001, '1,234,567.89')).toBe('0.00');
  });
});
