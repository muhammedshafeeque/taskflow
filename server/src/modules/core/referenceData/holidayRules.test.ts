import { datesOfEntry, datesOfRule, easterSunday, orthodoxEasterSunday, parseHolidayRule } from './holidayRules';
import { holidayPlaces, publicHolidays } from './holidays';

const dates = (rule: string, year: number) => {
  const p = parseHolidayRule(rule);
  if (!p) throw new Error(`could not read ${rule}`);
  return datesOfRule(p, year).map((d) => d.date);
};
const day = (t: number) => new Date(t).toISOString().slice(0, 10);

describe('holiday rules (AUT-262)', () => {
  it('works out Easter, both western and orthodox', () => {
    expect(day(easterSunday(2027))).toBe('2027-03-28');
    expect(day(easterSunday(2026))).toBe('2026-04-05');
    expect(day(orthodoxEasterSunday(2027))).toBe('2027-05-02');
    expect(dates('easter -2', 2027)).toEqual(['2027-03-26']);
  });

  it('reads fixed dates, weekdays in a month and weekdays before or after a date', () => {
    expect(dates('01-26', 2027)).toEqual(['2027-01-26']);
    expect(dates('3rd monday in January', 2027)).toEqual(['2027-01-18']);
    expect(dates('4th thursday in November', 2027)).toEqual(['2027-11-25']);
    expect(dates('friday after 4th thursday in November', 2027)).toEqual(['2027-11-26']);
    expect(dates('last monday in May', 2027)).toEqual(['2027-05-31']);
    expect(dates('monday before 06-01', 2027)).toEqual(['2027-05-31']);
    // "before" never means the day itself: 25 May 2026 is a Monday, so Victoria Day is the 18th.
    expect(dates('monday before 05-25', 2026)).toEqual(['2026-05-18']);
    expect(dates('monday before October', 2027)).toEqual(['2027-09-27']);
    expect(dates('Thursday before 2nd Friday after 01-01 since 2025', 2027)).toEqual(['2027-01-07']);
  });

  it('moves or adds a day when the holiday falls on a weekend', () => {
    expect(dates('12-25 and if sunday then next monday if saturday then previous friday', 2027)).toEqual(['2027-12-25', '2027-12-24']);
    expect(dates('substitutes 01-01 if sunday then next monday', 2023)).toEqual(['2023-01-02']);
    expect(dates('substitutes 01-01 if sunday then next monday', 2027)).toEqual([]);
    expect(dates('04-15 if friday then next monday if saturday,sunday then next tuesday', 2028)).toEqual(['2028-04-18']);
  });

  it('keeps to the years a rule applies and expands holidays of several days', () => {
    expect(dates('06-19 and if sunday then next monday if saturday then previous friday since 2021', 2020)).toEqual([]);
    expect(dates('tuesday after 1st monday in November every 4 years since 1848', 2028)).toEqual(['2028-11-07']);
    expect(dates('tuesday after 1st monday in November every 4 years since 1848', 2027)).toEqual([]);
    expect(dates('1st friday in August P4D since 2024 and prior to 2026', 2025)).toEqual(['2025-08-01', '2025-08-02', '2025-08-03', '2025-08-04']);
    expect(dates('12-26 not on monday, friday', 2025)).toEqual([]);
    expect(datesOfEntry({ rule: '04-02', name: 'Malvinas', disable: ['2020-04-02'], enable: ['2020-03-31'] }, 2020)).toEqual([{ date: '2020-03-31', substitute: false }]);
  });

  it('leaves out rules that follow the moon or depend on other holidays', () => {
    expect(parseHolidayRule('1 Shawwal P3D')).toBeNull();
    expect(parseHolidayRule('chinese 01-0-01')).toBeNull();
    expect(parseHolidayRule('09-22 if 09-21 and 09-23 is public holiday')).toBeNull();
  });
});

describe('shipped public holidays', () => {
  it('has national and state holidays, and the states of a country', () => {
    const india = holidayPlaces().find((p) => p.code === 'IN')!;
    expect(india.states.map((s) => s.code)).toContain('KL');
    const kerala = publicHolidays('IN', 'KL', 2027);
    expect(kerala.map((h) => h.name)).toEqual(expect.arrayContaining(['Republic Day', 'Independence Day', 'Kerala Formation Day']));
    expect(kerala.find((h) => h.name === 'Republic Day')).toMatchObject({ date: '2027-01-26', place: 'IN', type: 'public' });
    expect(publicHolidays('IN', undefined, 2027).map((h) => h.name)).not.toContain('Kerala Formation Day');
  });

  it('gives each holiday a key that stays the same, so importing again finds it', () => {
    const a = publicHolidays('US', undefined, 2027);
    expect(a.find((h) => /Thanksgiving/.test(h.name))).toMatchObject({ date: '2027-11-25' });
    expect(publicHolidays('US', undefined, 2027).map((h) => h.sourceKey)).toEqual(a.map((h) => h.sourceKey));
    expect(new Set(a.map((h) => h.sourceKey)).size).toBe(a.length);
  });

  it('refuses countries and states it has no rules for', () => {
    expect(() => publicHolidays('ZZ', undefined, 2027)).toThrow(/no holiday rules/);
    expect(() => publicHolidays('IN', 'ZZ', 2027)).toThrow(/no holiday rules/);
  });
});
