import { formatDateAs, formatNumber, numberLocale, regional, setRegional } from './regional';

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
