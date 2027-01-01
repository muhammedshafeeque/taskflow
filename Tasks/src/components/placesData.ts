/** Country and region data for the pickers in places.tsx (AUT-258, AUT-259). */
import { useEffect, useState } from 'react';
import { coreApi, type CoreCountry, type CoreRegion } from '../lib/api';

/** Lower case, no accents, "&" as "and", "St." as "Saint" and punctuation dropped, as the server matches. */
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

let countriesCache: Promise<CoreCountry[]> | null = null;
let cacheToken = '';

/** Every active country, loaded once per sign-in. Any member of the workspace may read them. */
export function useCountries(token: string | null | undefined): CoreCountry[] {
  const [rows, setRows] = useState<CoreCountry[]>([]);
  useEffect(() => {
    if (!token) return;
    if (!countriesCache || cacheToken !== token) {
      cacheToken = token;
      countriesCache = coreApi.listCountries(token, true).then((r) => (r.success && Array.isArray(r.data) ? r.data : []));
    }
    let live = true;
    void countriesCache.then((list) => live && setRows(list));
    return () => {
      live = false;
    };
  }, [token]);
  return rows;
}

/** The country a code, name or other name stands for. */
export function findCountry(countries: CoreCountry[], value: unknown): CoreCountry | undefined {
  const key = placeKey(value);
  if (!key) return undefined;
  return countries.find((c) => [c.iso2, c.iso3, c.name, ...(c.otherNames ?? [])].some((n) => n && placeKey(n) === key));
}

function scoreCountry(c: CoreCountry, q: string): number {
  const names = [c.name, ...(c.otherNames ?? [])].map(placeKey);
  if (placeKey(c.iso2) === q || placeKey(c.iso3) === q || names.includes(q)) return 100;
  if (names.some((n) => n.startsWith(q))) return 80;
  if (names.some((n) => n.includes(q))) return 50;
  return -1;
}

export function searchCountries(countries: CoreCountry[], text: string, limit = 12): CoreCountry[] {
  const q = placeKey(text);
  if (!q) return countries.slice(0, limit);
  return countries
    .map((c) => ({ c, s: scoreCountry(c, q) }))
    .filter((x) => x.s >= 0)
    .sort((a, b) => b.s - a.s || a.c.name.localeCompare(b.c.name))
    .slice(0, limit)
    .map((x) => x.c);
}

/** A country's regions matching the text, searched on the server (a country can have hundreds). */
export function useRegionSearch(token: string | null | undefined, country: string | null | undefined, text: string): CoreRegion[] {
  const [rows, setRows] = useState<CoreRegion[]>([]);
  const code = String(country ?? '').toUpperCase();
  useEffect(() => {
    if (!token || !/^[A-Z]{2}$/.test(code)) return;
    let live = true;
    const t = setTimeout(() => {
      void coreApi.listRegions(token, code, text.trim(), 50).then((r) => live && setRows(r.success && Array.isArray(r.data) ? r.data : []));
    }, 200);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [token, code, text]);
  return /^[A-Z]{2}$/.test(code) ? rows : [];
}

/**
 * The state or region of one country. Suggests that country's regions and still takes typed text, for a country
 * with no list. `onPick(null)` is never called: typing clears the code through `onChange`.
 */
