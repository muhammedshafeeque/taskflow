#!/usr/bin/env node
/**
 * Rebuilds the list of Indian bank branch codes (IFSC) Autrium ships (AUT-270), so a mistyped IFSC is caught and the
 * bank is named without asking any outside service.
 *
 *   node reference-data/ifsc.mjs [version]
 *
 * Reads the `ifsc` package (Razorpay) from the npm registry: src/IFSC.json (every IFSC, by bank), banknames.json,
 * sublet.json and custom-sublets.json (codes of smaller banks that clear through a larger one). None of its code is
 * run. Its readme says the code is MIT and the data set is public domain, taken from the Reserve Bank of India's NEFT
 * and RTGS lists and NPCI's member lists. Branch names, cities and NEFT/RTGS/IMPS support are in the larger release
 * file (IFSC.csv), which an administrator loads in Core > Standard lists.
 *
 * Writes src/modules/core/referenceData/lists/ifsc.json, LICENSE-ifsc.txt and its entry in manifest.json (other entries
 * are kept). Codes are kept as ranges ("1-40,52"), so the file is a third of the package's size.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(here, '../src/modules/core/referenceData/lists');
const work = mkdtempSync(path.join(tmpdir(), 'autrium-ifsc-'));

const version = process.argv[2] || '2.0.50';
const meta = await (await fetch(`https://registry.npmjs.org/ifsc/${version}`)).json();
const times = await (await fetch('https://registry.npmjs.org/ifsc')).json();
const published = String(times.time?.[version] ?? '').slice(0, 10);
const res = await fetch(meta.dist.tarball);
if (!res.ok) throw new Error(`${meta.dist.tarball}: ${res.status}`);
writeFileSync(path.join(work, 'i.tgz'), Buffer.from(await res.arrayBuffer()));
mkdirSync(path.join(work, 'pkg'));
execFileSync('tar', ['xzf', path.join(work, 'i.tgz'), '-C', path.join(work, 'pkg')]);
const read = (f) => JSON.parse(readFileSync(path.join(work, 'pkg/package/src', f), 'utf8'));

const codes = read('IFSC.json');
const names = read('banknames.json');
const sublets = { ...read('sublet.json'), ...read('custom-sublets.json') };

/** Branch part of each code: numbers as ranges, the rest as text. */
const banks = {};
let count = 0;
for (const [bank, list] of Object.entries(codes)) {
  const nums = [...new Set(list.filter((x) => typeof x === 'number'))].sort((a, b) => a - b);
  const strs = [...new Set(list.filter((x) => typeof x === 'string'))].sort();
  count += nums.length + strs.length;
  const parts = [];
  for (let i = 0; i < nums.length; ) {
    let j = i;
    while (j + 1 < nums.length && nums[j + 1] === nums[j] + 1) j++;
    parts.push(i === j ? String(nums[i]) : `${nums[i]}-${nums[j]}`);
    i = j + 1;
  }
  banks[bank] = { n: parts.join(','), s: strs.join(',') };
}
if (count < 100_000) throw new Error(`expected well over 100,000 codes, found ${count}`);

const file = {
  _about: 'Indian bank branch codes (IFSC) by bank, bank names, and codes of banks that clear through another. From the ifsc package (Razorpay), data public domain from RBI and NPCI lists. Written by reference-data/ifsc.mjs.',
  version: `ifsc-${version}`,
  published,
  codes: count,
  banks,
  names,
  sublets,
};
const body = `${JSON.stringify(file)}\n`;
writeFileSync(path.join(OUT, 'ifsc.json'), body);
writeFileSync(path.join(OUT, 'LICENSE-ifsc.txt'), readFileSync(path.join(work, 'pkg/package/LICENSE'), 'utf8'));

const manifestFile = path.join(OUT, 'manifest.json');
const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
const entry = {
  id: 'ifsc',
  file: 'ifsc.json',
  version: file.version,
  takenOn: new Date().toISOString().slice(0, 10),
  rows: count,
  checksum: `sha256:${createHash('sha256').update(body).digest('hex')}`,
  source: { name: 'IFSC data set by Razorpay (from RBI and NPCI lists)', url: 'https://github.com/razorpay/ifsc', version, licence: 'Data: public domain. Code: MIT', licenceUrl: 'https://github.com/razorpay/ifsc#license' },
  credit: 'Indian bank branch codes from the IFSC data set by Razorpay, taken from Reserve Bank of India and NPCI lists.',
  name: 'Indian bank branch codes (IFSC)',
  description: 'Checks an IFSC on employee bank details and before salary payment files, and names the bank. Branch names and cities come from the release file an administrator loads.',
  fileOnly: true,
  notes: `Package version ${version}${published ? `, published ${published}` : ''}. Lookups use this file and the loaded release file only; no outside IFSC service is called.`,
};
manifest.dataSets = [...manifest.dataSets.filter((d) => d.id !== entry.id), entry];
writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`ifsc: ${count} codes for ${Object.keys(banks).length} banks, ${Object.keys(names).length} bank names, ${Object.keys(sublets).length} sublets, ${(body.length / 1024).toFixed(0)} KB`);
