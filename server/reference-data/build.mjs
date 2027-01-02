#!/usr/bin/env node
/**
 * Rebuilds the standard lists Autrium ships (AUT-256): currencies (AUT-257), countries (AUT-258) and states and
 * regions (AUT-259), from Unicode CLDR, plus the additions in curated.json.
 *
 *   node reference-data/build.mjs [cldrVersion]
 *
 * Downloads the CLDR JSON packages from the npm registry and the subdivision names from the CLDR repository, writes
 * src/modules/core/referenceData/lists/*.json and their manifest (source, version, date, licence, credit, checksum).
 * Phone numbering plans (AUT-261) are written by phone.mjs and public holidays (AUT-262) by holidays.mjs; their manifest entries are kept here.
 * Needs Node 18+ and `tar`. Nothing here runs while people use the app: the server only reads the files written here.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(here, '../src/modules/core/referenceData/lists');
const curated = JSON.parse(readFileSync(path.join(here, 'curated.json'), 'utf8'));
const work = mkdtempSync(path.join(tmpdir(), 'autrium-refdata-'));

async function download(url, file) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  writeFileSync(file, buf);
  return buf;
}

async function npmPackage(name, version) {
  const meta = await (await fetch(`https://registry.npmjs.org/${name}/${version ?? 'latest'}`)).json();
  const tgz = path.join(work, `${name}.tgz`);
  await download(meta.dist.tarball, tgz);
  const dir = path.join(work, name);
  mkdirSync(dir, { recursive: true });
  execFileSync('tar', ['xzf', tgz, '-C', dir]);
  return { dir: path.join(dir, 'package'), version: meta.version, licence: meta.license };
}
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const ascii = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');

const core = await npmPackage('cldr-core', process.argv[2]);
const numbers = await npmPackage('cldr-numbers-full', core.version);
const names = await npmPackage('cldr-localenames-full', core.version);
const tag = `release-${core.version.replace(/\.0$/, '').replace(/\./g, '-')}`;
const subdivisionXml = (await download(`https://raw.githubusercontent.com/unicode-org/cldr/${tag}/common/subdivisions/en.xml`, path.join(work, 'subdivisions-en.xml'))).toString('utf8');
const validityXml = (await download(`https://raw.githubusercontent.com/unicode-org/cldr/${tag}/common/validity/region.xml`, path.join(work, 'region.xml'))).toString('utf8');
const licence = readFileSync(path.join(core.dir, 'LICENSE'), 'utf8');

const supp = (f) => readJson(path.join(core.dir, 'supplemental', f)).supplemental;
const codeMappings = supp('codeMappings.json').codeMappings;
const currencyData = supp('currencyData.json').currencyData;
const containment = supp('territoryContainment.json').territoryContainment;
const subdivisionContainment = supp('subdivisionContainment.json').subdivisionContainment;
const subdivisionAlias = supp('aliases.json').metadata.alias.subdivisionAlias;
const territoryNames = readJson(path.join(names.dir, 'main/en/territories.json')).main.en.localeDisplayNames.territories;
const currencyNames = readJson(path.join(numbers.dir, 'main/en/currencies.json')).main.en.numbers.currencies;

// ── Regions of the world, for grouping countries ───────────────────────────
const parentOf = new Map();
for (const [id, v] of Object.entries(containment)) {
  if (id.includes('-status-') || v._grouping) continue;
  for (const child of v._contains ?? []) if (!parentOf.has(child)) parentOf.set(child, id);
}
const continentIds = new Set(['002', '009', '019', '142', '150']);
function worldRegion(code) {
  let sub = parentOf.get(code);
  let top = sub;
  while (top && !continentIds.has(top)) top = parentOf.get(top);
  if (sub === top) sub = undefined;
  return { region: top ? territoryNames[top] : undefined, subregion: sub ? territoryNames[sub] : undefined };
}

// ── Which currency each country uses now ───────────────────────────────────
const currentByCountry = {};
const everTender = new Set();
for (const [country, list] of Object.entries(currencyData.region)) {
  for (const entry of list) {
    for (const [code, v] of Object.entries(entry)) {
      if (v._tender !== 'false') everTender.add(code);
      if (!v._to && v._tender !== 'false') (currentByCountry[country] ??= []).push(code);
    }
  }
}

// ── Countries (ISO 3166-1, as CLDR has them) ───────────────────────────────
function expand(range) {
  // "AQ~U" → AQ AR AS AT AU
  const [from, last] = range.split('~');
  if (!last) return [from];
  const out = [];
  const head = from.slice(0, from.length - last.length);
  for (let c = from.charCodeAt(from.length - 1); c <= last.charCodeAt(last.length - 1); c++) out.push(head + String.fromCharCode(c));
  return out;
}
const regular = validityXml.match(/<id type=['"]region['"] idStatus=['"]regular['"]>([\s\S]*?)<\/id>/)[1].replace(/<!--[\s\S]*?-->/g, '').trim().split(/\s+/).flatMap(expand);
const countries = regular
  .filter((code) => codeMappings[code]?._numeric || code === 'XK')
  .map((iso2) => {
    const m = codeMappings[iso2] ?? {};
    const alt = Object.entries(territoryNames).filter(([k]) => k.startsWith(`${iso2}-alt-`)).map(([, v]) => v);
    const name = curated.countries.displayNames[iso2] ?? territoryNames[iso2];
    const other = [...new Set([territoryNames[iso2], ...alt, ...(curated.countries.otherNames[iso2] ?? [])])].filter((n) => n !== name);
    const currencyCodes = currentByCountry[iso2] ?? [];
    return {
      iso2,
      iso3: m._alpha3 ?? (iso2 === 'XK' ? 'XKX' : undefined),
      numeric: m._numeric,
      name,
      otherNames: other,
      ...worldRegion(iso2),
      currencyCode: currencyCodes[0],
      currencyCodes,
    };
  })
  .sort((a, b) => a.name.localeCompare(b.name));

// ── Currencies (ISO 4217) ──────────────────────────────────────────────────
const cur = curated.currencies;
const isoCodes = new Set([
  ...Object.entries(codeMappings).filter(([k, v]) => k.length === 3 && v._numeric).map(([k]) => k),
  ...Object.keys(cur.numeric),
]);
const current = new Set(Object.values(currentByCountry).flat());
const usersOf = (code) => countries.filter((c) => c.currencyCodes.includes(code));
const currencies = [...isoCodes]
  .filter((code) => !cur.leaveOut.includes(code))
  .map((code) => {
    const n = currencyNames[code] ?? {};
    const users = usersOf(code);
    const fund = cur.funds.includes(code);
    return {
      code,
      numeric: codeMappings[code]?._numeric ?? cur.numeric[code],
      name: n.displayName ?? code,
      symbol: n.symbol ?? code,
      narrowSymbol: n['symbol-alt-narrow'] ?? n.symbol ?? code,
      decimalDigits: cur.minorUnits[code] ?? 2,
      countries: users.map((c) => c.name),
      countryCodes: users.map((c) => c.iso2),
      ...(fund ? { fund: true } : {}),
      retired: !fund && !current.has(code),
    };
  })
  .sort((a, b) => a.code.localeCompare(b.code));

// ── States and regions (ISO 3166-2 based, as CLDR has them) ────────────────
const subNames = Object.fromEntries([...subdivisionXml.matchAll(/<subdivision type="([a-z0-9]+)">([^<]+)<\/subdivision>/g)].map((m) => [m[1], m[2]]));
const isoCode = (cldr, country) => `${country}-${cldr.slice(2).toUpperCase()}`;
const replacedBy = {};
for (const [from, v] of Object.entries(subdivisionAlias)) if (v._replacement && !v._replacement.includes(' ')) replacedBy[from] = v._replacement;
for (const [from, to] of Object.entries(curated.regions.replacedCodes)) if (from !== '_about') replacedBy[from] = to;
const iso2Set = new Set(countries.map((c) => c.iso2));
const regions = [];
for (const [country, v] of Object.entries(subdivisionContainment)) {
  if (!iso2Set.has(country)) continue;
  const types = curated.regions.types[country] ?? {};
  for (const id of v._contains ?? []) {
    const local = id.slice(2);
    const code = isoCode(id, country);
    const oldIds = Object.entries(replacedBy).filter(([, to]) => to === id).map(([from]) => from);
    const oldNames = oldIds.map((o) => subNames[o]).filter(Boolean);
    let name = subNames[id] ?? code;
    // CLDR spells a few names with diacritics; where its own older entry has the plain spelling, use that.
    const plain = oldNames.find((o) => o === ascii(name));
    if (plain) name = plain;
    if (curated.regions.plainNames.countries.includes(country)) name = ascii(name);
    const otherNames = [...new Set([...oldNames, ...oldIds.map((o) => isoCode(o, country)), ...(curated.regions.otherNames[code] ?? []), ascii(name)])].filter((n) => n && n !== name);
    const gst = country === 'IN' ? curated.regions.gstStateCodes[local] : undefined;
    regions.push({ countryCode: country, code, name, otherNames, type: types[local] ?? types.default ?? 'region', ...(gst ? { gstStateCode: gst } : {}) });
  }
}
regions.sort((a, b) => a.countryCode.localeCompare(b.countryCode) || a.name.localeCompare(b.name));

// ── Write files and the manifest ───────────────────────────────────────────
const takenOn = new Date().toISOString().slice(0, 10);
const credit = 'Contains data from the Unicode Common Locale Data Repository (CLDR), © Unicode, Inc., under the Unicode License V3.';
const cldrSource = { name: 'Unicode CLDR', url: 'https://github.com/unicode-org/cldr-json', version: core.version, licence: core.licence, licenceUrl: 'https://www.unicode.org/license.txt' };
function write(id, rows, extra) {
  const body = `${JSON.stringify({ id, version: `cldr-${core.version}`, rows }, null, 0)}\n`;
  writeFileSync(path.join(OUT, `${id}.json`), body);
  return { id, file: `${id}.json`, version: `cldr-${core.version}`, takenOn, rows: rows.length, checksum: `sha256:${createHash('sha256').update(body).digest('hex')}`, source: cldrSource, credit, ...extra };
}
mkdirSync(OUT, { recursive: true });
const manifest = {
  _about: 'Written by reference-data/build.mjs. Each data set: where it came from, its version and licence, the credit to show, and a checksum of the file.',
  dataSets: [
    write('currencies', currencies, { packages: ['cldr-core', 'cldr-numbers-full'], notes: 'Codes, names, symbols and which country uses which currency from CLDR. Decimal places are the ISO 4217 minor units, and numeric codes newer than CLDR, from reference-data/curated.json. Minor units checked against ISO 4217 List One (SIX, published 2026-09-17) on 2027-01-02 (AUT-360): all match. XDR, XSU and XUA have no minor unit in List One and are shown with 2. Precious metals, test codes and bond-market units are left out.' }),
    write('countries', countries, { packages: ['cldr-core', 'cldr-localenames-full'], notes: 'ISO 3166-1 codes as CLDR has them (regular regions with a numeric code, plus Kosovo, XK). Other names from CLDR short and variant names and reference-data/curated.json.' }),
    write('regions', regions, { packages: ['cldr-core'], extraSources: [`https://github.com/unicode-org/cldr/blob/${tag}/common/subdivisions/en.xml`], notes: 'Top-level ISO 3166-2 subdivisions from CLDR subdivision containment and English names. Types and Indian GST state codes are from reference-data/curated.json. GST state codes checked against the GSTN e-invoice State Codes list on 2027-01-02 (AUT-360): all 36 match. 25 (Daman and Diu) is accepted as a GSTIN prefix for IN-DH beside 26; 96, 97 and 99 are left out because they are not ISO 3166-2 regions.' }),
  ],
};
// Entries other scripts write (phone.mjs: phonePlans) are kept as they are.
try {
  const before = JSON.parse(readFileSync(path.join(OUT, 'manifest.json'), 'utf8'));
  const mine = new Set(manifest.dataSets.map((d) => d.id));
  manifest.dataSets.push(...before.dataSets.filter((d) => !mine.has(d.id)));
} catch {
  // No manifest yet.
}
writeFileSync(path.join(OUT, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
writeFileSync(path.join(OUT, 'LICENSE-Unicode-CLDR.txt'), licence);
console.log(manifest.dataSets.map((d) => `${d.id}: ${d.rows} rows (${d.version})`).join('\n'));
