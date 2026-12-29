#!/usr/bin/env node
/**
 * Rebuilds the free and throwaway email domain lists Autrium ships (AUT-273): the duplicate check stops treating two
 * people at a free mailbox provider as one company, and leads with a throwaway address are marked (never refused).
 *
 *   node reference-data/emailDomains.mjs
 *
 * - Free providers: free-email-providers.json from the @emailcheck/free-email-providers package on the npm registry
 *   (github.com/email-check-app/free-email-providers, MIT; the successor of devmehq/free-email-providers).
 * - Throwaway domains: disposable_email_blocklist.conf from github.com/disposable-email-domains/disposable-email-domains
 *   (CC0 1.0).
 * None of their code is run. Both lists are large, so they are kept gzipped (base64) in the JSON; the server unpacks
 * them once. Domains on both lists are kept on the throwaway list only. Writes
 * src/modules/core/referenceData/lists/emailDomains.json and its entry in manifest.json (other entries are kept).
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(here, '../src/modules/core/referenceData/lists');
const work = mkdtempSync(path.join(tmpdir(), 'autrium-email-'));

const FREE_VERSION = '1.0.0';
const meta = await (await fetch(`https://registry.npmjs.org/@emailcheck/free-email-providers/${FREE_VERSION}`)).json();
const res = await fetch(meta.dist.tarball);
if (!res.ok) throw new Error(`${meta.dist.tarball}: ${res.status}`);
writeFileSync(path.join(work, 'f.tgz'), Buffer.from(await res.arrayBuffer()));
mkdirSync(path.join(work, 'pkg'));
execFileSync('tar', ['xzf', path.join(work, 'f.tgz'), '-C', path.join(work, 'pkg')]);
const freeAll = JSON.parse(readFileSync(path.join(work, 'pkg/package/free-email-providers.json'), 'utf8'));

const DISPOSABLE = 'https://raw.githubusercontent.com/disposable-email-domains/disposable-email-domains/master/disposable_email_blocklist.conf';
const dres = await fetch(DISPOSABLE);
if (!dres.ok) throw new Error(`${DISPOSABLE}: ${dres.status}`);
const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const clean = (list) => [...new Set(list.map((d) => String(d).trim().toLowerCase()).filter((d) => DOMAIN.test(d)))].sort();
const disposable = clean((await dres.text()).split('\n').filter((l) => !l.startsWith('#')));
const disposableSet = new Set(disposable);
const free = clean(freeAll).filter((d) => !disposableSet.has(d));
for (const must of ['gmail.com', 'outlook.com', 'yahoo.co.in', 'rediffmail.com']) if (!free.includes(must)) throw new Error(`${must} missing from the free list`);
if (!disposable.includes('mailinator.com')) throw new Error('mailinator.com missing from the throwaway list');

const pack = (list) => gzipSync(Buffer.from(list.join('\n')), { level: 9 }).toString('base64');
const file = {
  _about: 'Free mailbox providers and throwaway email domains, each a gzipped, base64, newline-separated list. Written by reference-data/emailDomains.mjs.',
  version: `free-${FREE_VERSION}.disposable-${new Date().toISOString().slice(0, 10)}`,
  freeCount: free.length,
  disposableCount: disposable.length,
  free: pack(free),
  disposable: pack(disposable),
};
const body = `${JSON.stringify(file, null, 1)}\n`;
writeFileSync(path.join(OUT, 'emailDomains.json'), body);

const manifestFile = path.join(OUT, 'manifest.json');
const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
const entry = {
  id: 'emailDomains',
  file: 'emailDomains.json',
  version: file.version,
  takenOn: new Date().toISOString().slice(0, 10),
  rows: free.length + disposable.length,
  checksum: `sha256:${createHash('sha256').update(body).digest('hex')}`,
  source: { name: 'free-email-providers (email-check-app) and disposable-email-domains', url: 'https://github.com/disposable-email-domains/disposable-email-domains', version: file.version, licence: 'MIT (free providers); CC0 1.0 (throwaway domains)', licenceUrl: 'https://github.com/disposable-email-domains/disposable-email-domains/blob/master/LICENSE.txt' },
  credit: 'Free mailbox providers from the free-email-providers list (MIT) and throwaway domains from the disposable-email-domains list (CC0).',
  name: 'Free and throwaway email domains',
  description: 'Free mailbox domains are not treated as a company in the lead duplicate check, and leads with a throwaway address are marked. Each company can add or allow domains in CRM settings.',
  fileOnly: true,
  notes: `${free.length} free provider domains and ${disposable.length} throwaway domains. Domains on both lists count as throwaway.`,
};
manifest.dataSets = [...manifest.dataSets.filter((d) => d.id !== entry.id), entry];
writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`emailDomains: ${free.length} free, ${disposable.length} throwaway, ${(body.length / 1024).toFixed(0)} KB`);
