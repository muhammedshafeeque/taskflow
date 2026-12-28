/**
 * Countries and states as codes (AUT-258, AUT-259), worked out from the files the server ships (no database, no
 * network). A record keeps the text people typed and, beside it, the code when the match is certain: an exact
 * code, name or other name, ignoring case, accents, dots and extra spaces. Matching compares codes first and
 * falls back to the text for values that have no code.
 */
import countriesFile from './lists/countries.json';
import regionsFile from './lists/regions.json';

export type CountryRow = { iso2: string; iso3?: string; numeric?: string; name: string; otherNames: string[]; region?: string; subregion?: string; currencyCode?: string; currencyCodes: string[] };
export type RegionRow = { countryCode: string; code: string; name: string; otherNames: string[]; type: string; gstStateCode?: string };

/**
 * Lower case, no accents, "&" read as "and", "St." as "Saint", a leading "The" and punctuation dropped, so
 * "St. Lucia" and "Saint Lucia", or "The Gambia" and "Gambia", are one.
 */
export function placeKey(value: unknown): string {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[.,'’()]/g, ' ')
    .replace(/[\s_-]+/g, ' ')
    .trim()
    .replace(/^the /, '')
    .replace(/\bst\b/g, 'saint');
}

const countryRows = countriesFile.rows as unknown as CountryRow[];
const regionRows = regionsFile.rows as unknown as RegionRow[];

const countryByKey = new Map<string, CountryRow>();
for (const c of countryRows) {
  for (const k of [c.iso2, c.iso3, c.name, ...c.otherNames]) {
    const key = placeKey(k);
    if (key && !countryByKey.has(key)) countryByKey.set(key, c);
  }
}

/** Per country: name, other name, short code ("KL") and full code ("IN-KL") of each region. */
const regionsByCountry = new Map<string, Map<string, RegionRow>>();
const regionByCode = new Map<string, RegionRow>();
for (const r of regionRows) {
  regionByCode.set(r.code, r);
  const map = regionsByCountry.get(r.countryCode) ?? new Map<string, RegionRow>();
  regionsByCountry.set(r.countryCode, map);
  for (const k of [r.code, r.code.slice(r.countryCode.length + 1), r.name, ...r.otherNames]) {
    const key = placeKey(k);
    if (key && !map.has(key)) map.set(key, r);
  }
}

export const standardCountries = (): readonly CountryRow[] => countryRows;
export const standardRegions = (): readonly RegionRow[] => regionRows;

/** The country a code, name or other name stands for, or null when it isn't certain. */
export function resolveCountry(value: unknown): CountryRow | null {
  const key = placeKey(value);
  return key ? countryByKey.get(key) ?? null : null;
}

/** The region a code, name or other name stands for within a country; a full code ("IN-KL") needs no country. */
export function resolveRegion(countryCode: unknown, value: unknown): RegionRow | null {
  const raw = String(value ?? '').trim().toUpperCase();
  const full = regionByCode.get(raw);
  const country = String(countryCode ?? '').trim().toUpperCase();
  if (full && (!country || full.countryCode === country)) return full;
  if (!country) return null;
  const key = placeKey(value);
  return key ? regionsByCountry.get(country)?.get(key) ?? null : null;
}

export function hasRegions(countryCode: unknown): boolean {
  return regionsByCountry.has(String(countryCode ?? '').trim().toUpperCase());
}

/** What a country value compares as: its code when known, else its text. */
export function countryKey(value: unknown): string {
  return resolveCountry(value)?.iso2 ?? placeKey(value);
}

/** What a region value compares as within a country: its full code when known, else its text. */
export function regionKey(countryCode: unknown, value: unknown): string {
  return resolveRegion(countryCode, value)?.code ?? placeKey(value);
}

export type PlaceFacts = { country?: string | null; countryCode?: string | null; region?: string | null; regionCode?: string | null };

/** The country of a record: its saved code, else its text. */
export function factCountryKey(f: PlaceFacts): string {
  return f.countryCode ? String(f.countryCode).toUpperCase() : countryKey(f.country);
}

/** The region of a record: its saved code, else its text read within the record's country. */
export function factRegionKey(f: PlaceFacts): string {
  if (f.regionCode) return String(f.regionCode).toUpperCase();
  const country = f.countryCode ?? resolveCountry(f.country)?.iso2 ?? null;
  return regionKey(country, f.region);
}

/** True when the list is empty or holds the record's country (codes, names and other names all count). */
export function countryInList(list: readonly string[] | undefined, f: PlaceFacts): boolean {
  if (!list?.length) return true;
  const mine = factCountryKey(f);
  return !!mine && list.some((v) => countryKey(v) === mine);
}

/** True when the list is empty or holds the record's region. Values are read within the record's country. */
export function regionInList(list: readonly string[] | undefined, f: PlaceFacts): boolean {
  if (!list?.length) return true;
  const mine = factRegionKey(f);
  if (!mine) return false;
  const country = f.countryCode ?? resolveCountry(f.country)?.iso2 ?? null;
  return list.some((v) => regionKey(country, v) === mine);
}

/**
 * The codes to save beside a record's country and region text. A code that is given wins (and fills the text when
 * it is empty); otherwise the text is matched. A region that does not belong to the country is dropped from the codes.
 */
export function placeCodes(input: { country?: unknown; countryCode?: unknown; region?: unknown; regionCode?: unknown }): {
  country?: string;
  countryCode: string | null;
  region?: string;
  regionCode: string | null;
} {
  const givenCountry = input.countryCode ? resolveCountry(input.countryCode) : null;
  const country = givenCountry ?? resolveCountry(input.country);
  const countryCode = country?.iso2 ?? null;
  const givenRegion = input.regionCode ? resolveRegion(countryCode, input.regionCode) : null;
  const region = givenRegion ?? (countryCode ? resolveRegion(countryCode, input.region) : null);
  const out: ReturnType<typeof placeCodes> = { countryCode, regionCode: region && (!countryCode || region.countryCode === countryCode) ? region.code : null };
  if (givenCountry && !String(input.country ?? '').trim()) out.country = givenCountry.name;
  if (givenRegion && !String(input.region ?? '').trim()) out.region = givenRegion.name;
  return out;
}
