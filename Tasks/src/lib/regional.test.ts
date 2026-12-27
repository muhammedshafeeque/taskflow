import { parseDateAs, formatUtcDayAs, formatDateAs, formatNumber, numberLocale, regional, setRegional } from './regional';

describe('regional formats (AUT-195)', () => {
  afterEach(() => setRegional(null));
  const d = new Date(2026, 11, 5);

  it('writes dates the way the person chose', () => {
    expect(formatDateAs(d)).toBe('05/12/2026');
    expect(formatDateAs(d, 'MM/DD/YYYY')).toBe('12/05/2026');
    expect(formatDateAs(d, 'YYYY-MM-DD')).toBe('2026-12-05');
    expect(formatDateAs(d, 'DD.MM.YYYY')).toBe('05.12.2026');
    expect(formatDateAs(d, 'D MMM YYYY')).toBe('5 Dec 2026');
    setRegional({ dateFormat: 'YYYY-MM-DD' });
    expect(formatDateAs(d)).toBe('2026-12-05');
  });

  it('groups numbers the way the person chose, and falls back to the defaults', () => {
    setRegional({ numberFormat: '12,34,567.89' });
    expect(numberLocale()).toBe('en-IN');
    expect(formatNumber(1234567.5, { maximumFractionDigits: 2 })).toBe('12,34,567.5');
    setRegional({ numberFormat: 'unknown' });
    expect(numberLocale()).toBe('en-US');
    setRegional(null);
    expect(regional()).toMatchObject({ dateFormat: 'DD/MM/YYYY', weekStart: 1 });
  });
});

describe('the chosen date format in fields and documents (AUT-214)', () => {
  afterEach(() => setRegional(null));

  it('writes DD-MMM-YYYY', () => {
    expect(formatDateAs(new Date(2026, 11, 14), 'DD-MMM-YYYY')).toBe('14-Dec-2026');
  });

  it('reads a typed date in the chosen format', () => {
    expect(parseDateAs('14/12/2026', 'DD/MM/YYYY')).toBe('2026-12-14');
    expect(parseDateAs('12/14/2026', 'MM/DD/YYYY')).toBe('2026-12-14');
    expect(parseDateAs('2026-12-14', 'MM/DD/YYYY')).toBe('2026-12-14');
    expect(parseDateAs('14-Dec-2026', 'DD-MMM-YYYY')).toBe('2026-12-14');
    expect(parseDateAs('5 dec 2026', 'D MMM YYYY')).toBe('2026-12-05');
    expect(parseDateAs('14.12.2026', 'DD.MM.YYYY')).toBe('2026-12-14');
    setRegional({ dateFormat: 'MM/DD/YYYY' });
    expect(parseDateAs('02/03/2026')).toBe('2026-02-03');
  });

  it('refuses days that do not exist and text that is not a date', () => {
    expect(parseDateAs('31/02/2026', 'DD/MM/YYYY')).toBeNull();
    expect(parseDateAs('14/12/2026', 'MM/DD/YYYY')).toBeNull();
    expect(parseDateAs('soon', 'DD/MM/YYYY')).toBeNull();
    expect(parseDateAs('14/12/26', 'DD/MM/YYYY')).toBeNull();
    expect(parseDateAs('', 'DD/MM/YYYY')).toBeNull();
  });

  it('writes a day stored at 00:00 UTC without the time zone moving it', () => {
    expect(formatUtcDayAs('2026-12-14T00:00:00.000Z', 'DD-MMM-YYYY')).toBe('14-Dec-2026');
    expect(formatUtcDayAs('bad', 'DD/MM/YYYY')).toBe('');
  });
});
