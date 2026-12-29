#!/usr/bin/env node
/**
 * Rebuilds the IBAN formats by country Autrium ships (AUT-271): length, the layout of the national part (BBAN), and
 * where the bank code sits, so a wrong IBAN gets a message that says what is wrong.
 *
 *   node reference-data/iban.mjs
 *
 * The formats are those of SWIFT's IBAN Registry. swift.com can't be reached from the build environment and the
 * registry's terms for reuse in a product were not found, so only the country lengths and layouts (facts from the
 * published rules) are kept, read from two MIT-licensed packages on the npm registry, without running their code:
 * ibantools (countrySpecs: length, BBAN pattern, bank code position, registry flag) and iban (the registry's example
 * IBAN per country, used to test the table). Countries not in the registry are left out.
 *
 * Writes src/modules/core/referenceData/lists/iban.json, its entry in manifest.json (other entries are kept) and the
 * lengths alone to src/shared/ibanLengths.ts for the web app.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(here, '../src/modules/core/referenceData/lists');
const work = mkdtempSync(path.join(tmpdir(), 'autrium-iban-'));

async function unpack(name, version) {
  const meta = await (await fetch(`https://registry.npmjs.org/${name}/${version}`)).json();
  const res = await fetch(meta.dist.tarball);
  if (!res.ok) throw new Error(`${meta.dist.tarball}: ${res.status}`);
  const dir = path.join(work, name);
  mkdirSync(dir);
  writeFileSync(path.join(dir, 'p.tgz'), Buffer.from(await res.arrayBuffer()));
  execFileSync('tar', ['xzf', path.join(dir, 'p.tgz'), '-C', dir]);
  return path.join(dir, 'package');
}

const tools = await unpack('ibantools', '4.5.7');
const src = readFileSync(path.join(tools, 'jsnext/ibantools.js'), 'utf8');
const block = src.slice(src.indexOf('export const countrySpecs = {'));
const specText = block.slice(0, block.indexOf('\n};'));
const examplesSrc = readFileSync(path.join(await unpack('iban', '0.0.14'), 'iban.js'), 'utf8');
const examples = Object.fromEntries([...examplesSrc.matchAll(/new Specification\("([A-Z]{2})",\s*(\d+),\s*"[^"]*",\s*"([A-Z0-9]+)"\)/g)].map((m) => [m[1], m[3]]));

/** "0-7" → [0, 8): start and end in the BBAN (ibantools counts bank and branch from the start of the BBAN). */
const range = (s) => {
  if (!s) return undefined;
  const [a, b] = s.split('-').map(Number);
  return [a, (b ?? a) + 1];
};

const countries = {};
// Bodies hold patterns with braces ({8}), so a body ends at the closing brace on its own line.
for (const m of specText.matchAll(/\n {4}([A-Z]{2}): \{(\}|[\s\S]*?\n {4}\})/g)) {
  const body = m[2];
  if (!/IBANRegistry: true/.test(body)) continue;
  const chars = Number(/chars: (\d+)/.exec(body)?.[1]);
  const bban = /bban_regexp: '([^']+)'/.exec(body)?.[1];
  if (!chars || !bban) throw new Error(`${m[1]}: no length or layout`);
  countries[m[1]] = {
    length: chars,
    bban,
    ...(range(/bank_identifier: '([^']+)'/.exec(body)?.[1]) ? { bank: range(/bank_identifier: '([^']+)'/.exec(body)[1]) } : {}),
    ...(range(/branch_indentifier: '([^']+)'/.exec(body)?.[1]) ? { branch: range(/branch_indentifier: '([^']+)'/.exec(body)[1]) } : {}),
    ...(/SEPA: true/.test(body) ? { sepa: true } : {}),
  };
}
const n = Object.keys(countries).length;
if (n < 80) throw new Error(`expected about 89 registry countries, found ${n}`);

const mod97 = (iban) => {
  const digits = (iban.slice(4) + iban.slice(0, 4)).replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let rem = 0;
  for (const ch of digits) rem = (rem * 10 + Number(ch)) % 97;
  return rem === 1;
};
const sample = {};
const skipped = [];
for (const [cc, spec] of Object.entries(countries)) {
  const ex = examples[cc];
  if (ex && ex.length === spec.length && new RegExp(spec.bban).test(ex.slice(4)) && mod97(ex)) sample[cc] = ex;
  else skipped.push(cc);
}

const file = {
  _about: "IBAN length, national layout (BBAN pattern) and bank code position for each country in SWIFT's IBAN Registry, with an example IBAN where one fits. Written by reference-data/iban.mjs.",
  version: 'iban-registry.ibantools-4.5.7',
  countries,
  examples: sample,
};
const body = `${JSON.stringify(file, null, 1)}\n`;
writeFileSync(path.join(OUT, 'iban.json'), body);

// The lengths alone, for the web app's hints while typing (it can't read the lists folder).
const lengths = Object.entries(countries).map(([cc, c]) => `  ${cc}: ${c.length},`).join('\n');
writeFileSync(
  path.join(here, '../src/shared/ibanLengths.ts'),
  `/** IBAN length by country (SWIFT IBAN Registry), for hints while typing. Written by reference-data/iban.mjs; the full check is on the server (AUT-271). */\nexport const IBAN_LENGTHS: Record<string, number> = {\n${lengths}\n};\n`
);

const manifestFile = path.join(OUT, 'manifest.json');
const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
const entry = {
  id: 'iban',
  file: 'iban.json',
  version: file.version,
  takenOn: new Date().toISOString().slice(0, 10),
  rows: n,
  checksum: `sha256:${createHash('sha256').update(body).digest('hex')}`,
  source: { name: 'IBAN Registry, SWIFT (lengths and layouts)', url: 'https://www.swift.com/standards/data-standards/iban-international-bank-account-number', version: 'via ibantools 4.5.7 (MIT)', licence: 'Facts from the published registry; the registry document itself is not copied', licenceUrl: 'https://github.com/Simplify/ibantools/blob/master/LICENSE.MIT' },
  credit: 'IBAN formats by country follow the IBAN Registry published by SWIFT.',
  name: 'IBAN formats',
  description: 'Checks an IBAN on employee bank details: the country, its length, its layout and the check digits, each with its own message.',
  fileOnly: true,
  notes: `Only the length, layout and bank code position per country are kept. Read from the ibantools package (MIT), with example IBANs from the iban package (MIT); ${skipped.length} countries have no example that fits (${skipped.join(', ')}). No BIC directory is included.`,
};
manifest.dataSets = [...manifest.dataSets.filter((d) => d.id !== entry.id), entry];
writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`iban: ${n} countries, ${Object.keys(sample).length} examples, no example for ${skipped.join(' ')}`);
