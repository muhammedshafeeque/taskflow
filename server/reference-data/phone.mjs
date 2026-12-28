#!/usr/bin/env node
/**
 * Rebuilds the phone numbering plans Autrium ships (AUT-261) from Google libphonenumber's metadata:
 * each country's calling code, national prefix ("0" in India, "1" in the US), international prefix and the
 * pattern its numbers follow.
 *
 *   node reference-data/phone.mjs [libphonenumberTag]
 *
 * Writes src/modules/core/referenceData/lists/phonePlans.json, its licence, and its entry in manifest.json (other
 * entries are kept). The server only reads the file; nothing is fetched while people use the app.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(here, '../src/modules/core/referenceData/lists');
const RAW = 'https://raw.githubusercontent.com/google/libphonenumber';

async function text(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return res.text();
}

let tag = process.argv[2];
if (!tag) {
  const notes = await text(`${RAW}/master/release_notes.txt`);
  tag = /:\s*(v\d+\.\d+\.\d+)/.exec(notes)?.[1];
  if (!tag) throw new Error('could not read the latest libphonenumber version from release_notes.txt');
}
const xml = await text(`${RAW}/${tag}/resources/PhoneNumberMetadata.xml`);
const licence = await text(`${RAW}/${tag}/LICENSE`);

// The metadata file is plain, regular XML: a <territory> element per region, with child descriptions.
const squash = (s) => s.replace(/\s+/g, '');
const attrs = (tagText) => Object.fromEntries([...tagText.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
const child = (body, name) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(body)?.[1];
const pattern = (body, desc) => {
  const d = new RegExp(`<${desc}>([\\s\\S]*?)</${desc}>`).exec(body)?.[1];
  const p = d ? child(d, 'nationalNumberPattern') : undefined;
  return p ? squash(p) : undefined;
};
const TYPES = ['fixedLine', 'mobile', 'tollFree', 'premiumRate', 'sharedCost', 'personalNumber', 'voip', 'pager', 'uan', 'voicemail'];
const lengthsOf = (body) => {
  const out = new Set();
  for (const t of TYPES) {
    const d = new RegExp(`<${t}>([\\s\\S]*?)</${t}>`).exec(body)?.[1];
    const pl = d && /<possibleLengths([^>]*)\/>/.exec(d)?.[1];
    if (!pl) continue;
    for (const part of (attrs(pl).national ?? '').split(',')) {
      const range = /^\[(\d+)-(\d+)\]$/.exec(part);
      if (range) for (let n = Number(range[1]); n <= Number(range[2]); n++) out.add(n);
      else if (/^\d+$/.test(part)) out.add(Number(part));
    }
  }
  return [...out].sort((a, b) => a - b);
};

const rows = [];
for (const m of xml.matchAll(/<territory\s([^>]*)>([\s\S]*?)<\/territory>/g)) {
  const a = attrs(m[1]);
  const body = m[2];
  // "001" is the non-geographic codes (+800, +882…); records always belong to a country.
  if (!/^[A-Z]{2}$/.test(a.id)) continue;
  const general = pattern(body, 'generalDesc');
  if (!general) continue;
  const leading = child(body.replace(/<availableFormats>[\s\S]*<\/availableFormats>/, ''), 'leadingDigits');
  const row = {
    iso2: a.id,
    callingCode: a.countryCode,
    ...(a.mainCountryForCode === 'true' ? { main: true } : {}),
    internationalPrefix: a.internationalPrefix,
    ...(a.nationalPrefix ? { nationalPrefix: a.nationalPrefix } : {}),
    ...(a.nationalPrefixForParsing ? { nationalPrefixForParsing: squash(a.nationalPrefixForParsing) } : {}),
    ...(a.nationalPrefixTransformRule ? { nationalPrefixTransformRule: a.nationalPrefixTransformRule } : {}),
    ...(leading ? { leadingDigits: squash(leading) } : {}),
    pattern: general,
    ...(pattern(body, 'mobile') ? { mobilePattern: pattern(body, 'mobile') } : {}),
    lengths: lengthsOf(body),
  };
  rows.push(row);
}
rows.sort((x, y) => x.iso2.localeCompare(y.iso2));

const version = `libphonenumber-${tag.replace(/^v/, '')}`;
const body = `${JSON.stringify({ id: 'phonePlans', version, rows }, null, 0)}\n`;
writeFileSync(path.join(OUT, 'phonePlans.json'), body);
writeFileSync(path.join(OUT, 'LICENSE-libphonenumber.txt'), licence);

const manifestFile = path.join(OUT, 'manifest.json');
const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
const entry = {
  id: 'phonePlans',
  file: 'phonePlans.json',
  version,
  takenOn: new Date().toISOString().slice(0, 10),
  rows: rows.length,
  checksum: `sha256:${createHash('sha256').update(body).digest('hex')}`,
  source: { name: 'Google libphonenumber', url: 'https://github.com/google/libphonenumber', version: tag.replace(/^v/, ''), licence: 'Apache-2.0', licenceUrl: 'https://www.apache.org/licenses/LICENSE-2.0' },
  credit: 'Contains phone numbering data from Google libphonenumber, © The Libphonenumber Authors, under the Apache License 2.0.',
  name: 'Phone numbering plans',
  description: 'Each country’s calling code, national prefix and number pattern, used to save phone numbers in their international form and to warn about numbers that look wrong.',
  fileOnly: true,
  notes: 'Calling codes, national and international prefixes and the general number pattern of each country from resources/PhoneNumberMetadata.xml. Formatting rules and the non-geographic codes (+800, +882…) are left out.',
};
manifest.dataSets = [...manifest.dataSets.filter((d) => d.id !== entry.id), entry];
writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`phonePlans: ${rows.length} countries (${version})`);
