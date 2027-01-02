/**
 * Public holidays by country and state (AUT-262), from the shipped date-holidays rules (lists/holidays.json,
 * rebuilt by reference-data/holidays.mjs). Each year's dates are worked out here from the rules, so any year can be
 * imported without a new file. Nothing is saved here.
 *
 * Since AUT-417 imports no longer read this: holidays are data (publicHolidayData.ts). A platform administrator can copy
 * a year of these rules into that list as a starting point and correct it there.
 */
import { ApiError } from '../../../utils/ApiError';
import file from './lists/holidays.json';
import { datesOfEntry, type HolidayRuleEntry, type HolidayType } from './holidayRules';

interface StateRules {
  name: string;
  rules: HolidayRuleEntry[];
  /** Country rules this state doesn't keep. */
  off?: string[];
}
interface CountryRules {
  name: string;
  rules: HolidayRuleEntry[];
  states?: Record<string, StateRules>;
  /** Holidays the file leaves out (mostly ones that follow the moon). */
  leftOut?: number;
}

const COUNTRIES = (file as unknown as { countries: Record<string, CountryRules> }).countries;
export const HOLIDAY_DATA_VERSION = (file as unknown as { version: string }).version;

/** Countries and states that have holiday rules, for the import dialog. */
export function holidayPlaces() {
  return Object.entries(COUNTRIES).map(([code, c]) => ({
    code,
    name: c.name,
    leftOut: c.leftOut ?? 0,
    states: Object.entries(c.states ?? {})
      .map(([s, st]) => ({ code: s, name: st.name }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  }));
}

export interface PublicHoliday {
  /** YYYY-MM-DD */
  date: string;
  name: string;
  type: HolidayType;
  /** A day off given because the holiday fell on a weekend. */
  substitute: boolean;
  /** Stable id of this holiday in this year, so a second import finds it even after HR moves or renames it. */
  sourceKey: string;
  /** Country or "IN-KL": who the rule belongs to. */
  place: string;
}

/** The public holidays of a country, or of one of its states, in a year. */
export function publicHolidays(country: string, state: string | undefined, year: number): PublicHoliday[] {
  const cc = String(country ?? '').toUpperCase();
  const c = COUNTRIES[cc];
  if (!c) throw new ApiError(404, 'There are no holiday rules for that country. Add holidays by hand or from a CSV file.');
  if (!Number.isInteger(year) || year < 1900 || year > 2099) throw new ApiError(400, 'Choose a year between 1900 and 2099');
  const sc = state ? String(state).toUpperCase() : undefined;
  const st = sc ? c.states?.[sc] : undefined;
  if (sc && !st) throw new ApiError(404, 'There are no holiday rules for that state');

  const own = new Set((st?.rules ?? []).map((r) => r.rule));
  const off = new Set(st?.off ?? []);
  const sources: Array<{ place: string; entry: HolidayRuleEntry }> = [
    ...c.rules.filter((r) => !own.has(r.rule) && !off.has(r.rule)).map((entry) => ({ place: cc, entry })),
    ...(st?.rules ?? []).map((entry) => ({ place: `${cc}-${sc}`, entry })),
  ];
  const out: PublicHoliday[] = [];
  for (const { place, entry } of sources) {
    datesOfEntry(entry, year).forEach((d, i) => {
      out.push({
        date: d.date,
        name: d.substitute ? `${entry.name} (substitute day)` : entry.name,
        type: entry.type ?? 'public',
        substitute: d.substitute,
        sourceKey: `holidays:${place}:${entry.rule}:${year}:${i}`,
        place,
      });
    });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name));
}

/** How many holidays of a country the file leaves out (mostly ones that follow the moon). */
export const holidaysLeftOut = (country: string) => COUNTRIES[String(country ?? '').toUpperCase()]?.leftOut ?? 0;
