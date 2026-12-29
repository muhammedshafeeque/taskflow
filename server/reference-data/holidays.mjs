#!/usr/bin/env node
/**
 * Rebuilds the public holiday rules Autrium ships (AUT-262) from the date-holidays data set.
 *
 *   node --experimental-strip-types reference-data/holidays.mjs [dateHolidaysVersion]
 *
 * Downloads the date-holidays package from the npm registry and reads only its data file (data/holidays.json) and
 * licence; none of its code is run. Keeps, per country and state, the rules that follow the Gregorian calendar
 * (fixed dates, Easter, "3rd monday in January", weekend substitutes), with English names. Rules that follow the
 * moon or another calendar are counted and left out, since their dates are announced each year.
 *
 * Writes src/modules/core/referenceData/lists/holidays.json, its licence, and its entry in manifest.json (other
 * entries are kept). The server works out each year's dates from the rules; nothing is fetched while people work.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseHolidayRule } from '../src/modules/core/referenceData/holidayRules.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(here, '../src/modules/core/referenceData/lists');
const work = mkdtempSync(path.join(tmpdir(), 'autrium-holidays-'));

const meta = await (await fetch(`https://registry.npmjs.org/date-holidays/${process.argv[2] ?? 'latest'}`)).json();
const res = await fetch(meta.dist.tarball);
if (!res.ok) throw new Error(`${meta.dist.tarball}: ${res.status}`);
const tgz = path.join(work, 'date-holidays.tgz');
writeFileSync(tgz, Buffer.from(await res.arrayBuffer()));
mkdirSync(path.join(work, 'pkg'));
execFileSync('tar', ['xzf', tgz, '-C', path.join(work, 'pkg')]);
const dir = path.join(work, 'pkg/package');
const data = JSON.parse(readFileSync(path.join(dir, 'data/holidays.json'), 'utf8'));
const licence = readFileSync(path.join(dir, 'LICENSE'), 'utf8');

const TYPES = new Map([['public', 'public'], ['bank', 'bank'], ['optional', 'optional'], ['observance', 'observance'], ['observence', 'observance']]);

function nameOf(day, langs) {
  const names = day.name ?? (day._name ? data.names[day._name]?.name : undefined);
  if (typeof names === 'string') return names;
  if (!names) return day._name ?? null;
  return names.en ?? names[langs?.[0]] ?? Object.values(names)[0] ?? null;
}

let skipped = 0;
let kept = 0;
/** Rules of one place, plus the country rules a state turns off. */
function compile(node, langs, counts) {
  const rules = [];
  const off = [];
  for (const [rule, day] of Object.entries(node.days ?? {})) {
    if (day === false) {
      off.push(rule);
      continue;
    }
    if (typeof day !== 'object' || day === null) continue;
    const type = TYPES.get(String(day.type ?? 'public').toLowerCase());
    if (!type) continue; // school holidays
    if (!parseHolidayRule(rule)) {
      counts.skipped++;
      skipped++;
      continue;
    }
    const name = nameOf(day, langs);
    if (!name) continue;
    const entry = { rule, name };
    if (type !== 'public') entry.type = type;
    if (day.substitute) entry.substitute = true;
    if (day.active) entry.active = day.active;
    if (day.disable) entry.disable = day.disable;
    if (day.enable) entry.enable = day.enable;
    rules.push(entry);
    kept++;
  }
  return { rules, off };
}

const countries = {};
for (const [code, node] of Object.entries(data.holidays).sort(([a], [b]) => a.localeCompare(b))) {
  if (!/^[A-Z]{2}$/.test(code)) continue;
  const langs = node.langs ?? [];
  const counts = { skipped: 0 };
  const own = compile(node, langs, counts);
  const states = {};
  for (const [s, st] of Object.entries(node.states ?? {})) {
    const c = compile(st, st.langs ?? langs, counts);
    states[s] = { name: typeof st.name === 'string' ? st.name : st.name?.en ?? Object.values(st.name ?? {})[0] ?? s, rules: c.rules };
    if (c.off.length) states[s].off = c.off;
  }
  const name = typeof node.names === 'object' ? node.names.en ?? Object.values(node.names)[0] : code;
  countries[code] = { name, rules: own.rules };
  if (Object.keys(states).length) countries[code].states = states;
  if (counts.skipped) countries[code].leftOut = counts.skipped;
}

const version = `date-holidays-${meta.version}`;
const file = { _about: `Public holiday rules from date-holidays ${meta.version} (data under CC BY-SA 4.0). Written by reference-data/holidays.mjs.`, version, countries };
const body = `${JSON.stringify(file)}\n`;
writeFileSync(path.join(OUT, 'holidays.json'), body);
writeFileSync(path.join(OUT, 'LICENSE-date-holidays.txt'), licence);

const manifestFile = path.join(OUT, 'manifest.json');
const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
const entry = {
  id: 'holidays',
  file: 'holidays.json',
  version,
  takenOn: new Date().toISOString().slice(0, 10),
  rows: kept,
  checksum: `sha256:${createHash('sha256').update(body).digest('hex')}`,
  source: { name: 'date-holidays', url: 'https://github.com/commenthol/date-holidays', version: meta.version, licence: 'CC-BY-SA-4.0 (data)', licenceUrl: 'https://creativecommons.org/licenses/by-sa/4.0/' },
  credit: 'Holiday rules from date-holidays by commenthol and contributors, based on Wikipedia articles, under CC BY-SA 4.0. The holiday file Autrium ships is shared under the same licence.',
  name: 'Public holidays',
  description: 'Public holidays by country and state, used by Import holidays on the HR holidays page. HR reviews each year before anything is saved.',
  fileOnly: true,
  notes: `Rules that follow the Gregorian calendar, with English names. ${skipped} holidays are left out, nearly all because they follow the moon or another calendar (Eid, Diwali, Chinese New Year…) and their dates are announced each year, the rest because their rule depends on other holidays: add them by hand or from a CSV file. School holidays are left out.`,
};
manifest.dataSets = [...manifest.dataSets.filter((d) => d.id !== entry.id), entry];
writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`holidays: ${Object.keys(countries).length} countries, ${kept} rules kept, ${skipped} other-calendar rules left out (${version}), ${body.length} bytes`);
