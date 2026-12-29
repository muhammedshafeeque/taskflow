#!/usr/bin/env node
/**
 * Rebuilds the software end-of-support list Autrium ships (AUT-272): for common operating systems, databases, runtimes
 * and servers, each release line (cycle) with its release date and the date security support ends.
 *
 *   node reference-data/software.mjs
 *
 * The data is endoflife.date's (MIT, endoflife.date contributors). Its API is in beta and endoflife.date can't be
 * reached from the build environment, so the product pages are read from the site's own repository
 * (github.com/endoflife-date/endoflife.date, products/*.md) and only each release's cycle, label, codename, release
 * date, end of support and LTS flag are kept. Assets record software from this list or typed by hand; no asset
 * detail is ever sent anywhere.
 *
 * Writes src/modules/core/referenceData/lists/software.json, LICENSE-endoflife-date.txt and its entry in
 * manifest.json (other entries are kept).
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(here, '../src/modules/core/referenceData/lists');
const RAW = 'https://raw.githubusercontent.com/endoflife-date/endoflife.date/master';

/** Products people keep on servers and computers, by endoflife.date's id. */
const PRODUCTS = [
  'ubuntu', 'debian', 'rhel', 'centos', 'rocky-linux', 'almalinux', 'amazon-linux', 'alpine-linux', 'sles', 'fedora',
  'windows-server', 'windows', 'macos', 'vmware-esxi',
  'postgresql', 'mysql', 'mariadb', 'mongodb', 'redis', 'mssqlserver', 'oracle-database', 'ibm-db2', 'elasticsearch',
  'nodejs', 'python', 'php', 'oracle-jdk', 'eclipse-temurin', 'dotnet',
  'nginx', 'apache-http-server', 'tomcat', 'kubernetes', 'docker-engine', 'openssl',
];

const unquote = (v) => {
  let s = v.replace(/\s+#.*$/, '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) s = s.slice(1, -1);
  return s;
};
/** A date, true (already ended), false (no end announced) or undefined. */
const dateOrBool = (v) => {
  if (v === undefined) return undefined;
  if (v === 'true') return true;
  if (v === 'false') return false;
  return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : undefined;
};

/** The front matter's title, category and releases list (one level of "- key: value" maps). */
function parseProduct(md) {
  const front = md.split(/^---\s*$/m)[1] ?? '';
  const lines = front.split('\n');
  const top = (k) => {
    const l = lines.find((x) => x.startsWith(`${k}:`));
    return l ? unquote(l.slice(k.length + 1)) : undefined;
  };
  const start = lines.findIndex((l) => /^releases:\s*$/.test(l));
  const releases = [];
  let cur = null;
  for (let i = start + 1; start >= 0 && i < lines.length; i++) {
    const l = lines[i];
    if (/^\S/.test(l)) break;
    const item = /^ {2}- (\w+):\s*(.*)$/.exec(l);
    const field = /^ {4}(\w+):\s*(.*)$/.exec(l);
    if (item) {
      cur = { [item[1]]: unquote(item[2]) };
      releases.push(cur);
    } else if (field && cur) cur[field[1]] = unquote(field[2]);
  }
  return { title: top('title'), category: top('category'), releaseLabel: top('releaseLabel'), releases };
}

const products = [];
for (const id of PRODUCTS) {
  const res = await fetch(`${RAW}/products/${id}.md`);
  if (!res.ok) throw new Error(`${id}: ${res.status}`);
  const p = parseProduct(await res.text());
  if (!p.title || !p.releases.length) throw new Error(`${id}: no title or releases`);
  const cycles = p.releases
    .filter((r) => r.releaseCycle)
    .map((r) => {
      const template = r.releaseLabel || p.releaseLabel || '';
      const label = template
        ? template.replace(/__RELEASE_CYCLE__/g, r.releaseCycle).replace(/__CODENAME__/g, r.codename ?? '').replace(/\s*''\s*/g, ' ').replace(/\s+/g, ' ').trim()
        : r.releaseCycle;
      return {
        cycle: r.releaseCycle,
        ...(label && label !== r.releaseCycle ? { label } : {}),
        ...(r.releaseDate && /^\d{4}-\d{2}-\d{2}$/.test(r.releaseDate) ? { released: r.releaseDate } : {}),
        // End of security support. Some products also have extended support (eoes) for a fee.
        eol: dateOrBool(r.eol) ?? false,
        ...(dateOrBool(r.eoes) !== undefined ? { extendedEol: dateOrBool(r.eoes) } : {}),
        ...(r.lts && r.lts !== 'false' ? { lts: true } : {}),
      };
    });
  products.push({ id, name: p.title, category: p.category ?? 'app', cycles });
}

const rows = products.reduce((n, p) => n + p.cycles.length, 0);
const file = {
  _about: 'Release lines and end-of-support dates of common software, from endoflife.date (MIT). Written by reference-data/software.mjs.',
  version: `endoflife-date.${new Date().toISOString().slice(0, 10)}`,
  products,
};
const body = `${JSON.stringify(file, null, 1)}\n`;
writeFileSync(path.join(OUT, 'software.json'), body);
writeFileSync(path.join(OUT, 'LICENSE-endoflife-date.txt'), await (await fetch(`${RAW}/LICENSE`)).text());

const manifestFile = path.join(OUT, 'manifest.json');
const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
const entry = {
  id: 'software',
  file: 'software.json',
  version: file.version,
  takenOn: new Date().toISOString().slice(0, 10),
  rows: products.length,
  checksum: `sha256:${createHash('sha256').update(body).digest('hex')}`,
  source: { name: 'endoflife.date', url: 'https://endoflife.date', version: file.version, licence: 'MIT', licenceUrl: 'https://github.com/endoflife-date/endoflife.date/blob/master/LICENSE' },
  credit: 'Software end-of-support dates from endoflife.date (MIT licence, endoflife.date contributors).',
  notes: `${products.length} products, ${rows} release lines. Read from the site's repository because the API is in beta; only release and support dates are kept.`,
};
manifest.dataSets = [...manifest.dataSets.filter((d) => d.id !== entry.id), entry];
writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`software: ${products.length} products, ${rows} release lines, ${(body.length / 1024).toFixed(0)} KB`);
