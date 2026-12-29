#!/usr/bin/env node
/**
 * Rebuilds the industry list Autrium ships (AUT-263): the 20 sectors of NAICS 2022 (US Census Bureau), plus everyday
 * names salespeople use ("SaaS", "Fintech") that each point to a sector.
 *
 *   node reference-data/industries.mjs
 *
 * The Census Bureau's own site can't be reached from the build environment, so the sector codes and titles are read
 * from the naicsjs package on the npm registry (NAICS_CODES.js, a plain table of the 2022 codes); none of its code is
 * run. The everyday names are Autrium's own, below. Writes src/modules/core/referenceData/lists/industries.json and its
 * entry in manifest.json (other entries are kept).
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(here, '../src/modules/core/referenceData/lists');
const work = mkdtempSync(path.join(tmpdir(), 'autrium-industries-'));

const meta = await (await fetch('https://registry.npmjs.org/naicsjs/2.0.0')).json();
const res = await fetch(meta.dist.tarball);
if (!res.ok) throw new Error(`${meta.dist.tarball}: ${res.status}`);
writeFileSync(path.join(work, 'n.tgz'), Buffer.from(await res.arrayBuffer()));
mkdirSync(path.join(work, 'pkg'));
execFileSync('tar', ['xzf', path.join(work, 'n.tgz'), '-C', path.join(work, 'pkg')]);
const table = readFileSync(path.join(work, 'pkg/package/NAICS_CODES.js'), 'utf8');

// Lines like  "31-33": "Manufacturing",  — the two-digit codes (and ranges) are the sectors.
const sectors = [...table.matchAll(/^\s*"(\d\d(?:-\d\d)?)":\s*"([^"]+)"/gm)].map((m) => ({ code: m[1], name: m[2] }));
if (sectors.length !== 20) throw new Error(`expected the 20 NAICS 2022 sectors, found ${sectors.length}`);

/** Everyday names, each pointing to the sector it belongs to. Other names are matched when old text is converted. */
const everyday = [
  { key: 'software_saas', label: 'Software and SaaS', naics: '51', otherNames: ['SaaS', 'Software', 'Software product', 'B2B SaaS', 'Software company'] },
  { key: 'it_services', label: 'IT services and consulting', naics: '54', otherNames: ['IT services', 'IT consulting', 'Information technology', 'Technology consulting', 'IT'] },
  { key: 'fintech', label: 'Fintech', naics: '52', otherNames: ['FinTech', 'Financial technology', 'Fintech company'] },
  { key: 'banking_financial', label: 'Banking and financial services', naics: '52', otherNames: ['Banking', 'BFSI', 'Financial services', 'Finance', 'Bank'] },
  { key: 'insurance', label: 'Insurance', naics: '52', otherNames: ['Insurtech', 'Insurance company'] },
  { key: 'ecommerce', label: 'E-commerce', naics: '44-45', otherNames: ['Ecommerce', 'E commerce', 'Online retail', 'D2C'] },
  { key: 'healthcare', label: 'Healthcare', naics: '62', otherNames: ['Health care', 'Hospital', 'Hospitals', 'Clinic', 'Healthtech'] },
  { key: 'pharma_life_sciences', label: 'Pharma and life sciences', naics: '31-33', otherNames: ['Pharma', 'Pharmaceuticals', 'Life sciences', 'Biotech', 'Biotechnology'] },
  { key: 'education', label: 'Education and edtech', naics: '61', otherNames: ['Education', 'EdTech', 'E-learning', 'School', 'University'] },
  { key: 'logistics', label: 'Logistics and supply chain', naics: '48-49', otherNames: ['Logistics', 'Supply chain', 'Shipping', 'Freight', 'Transportation'] },
  { key: 'telecom', label: 'Telecom', naics: '51', otherNames: ['Telecommunications', 'Telecoms'] },
  { key: 'media_entertainment', label: 'Media and entertainment', naics: '51', otherNames: ['Media', 'Entertainment', 'Publishing'] },
  { key: 'marketing_advertising', label: 'Marketing and advertising', naics: '54', otherNames: ['Marketing', 'Advertising', 'Digital marketing', 'Ad agency'] },
  { key: 'hospitality_travel', label: 'Hospitality and travel', naics: '72', otherNames: ['Hospitality', 'Hotels', 'Travel', 'Tourism', 'Restaurants'] },
  { key: 'automotive', label: 'Automotive', naics: '31-33', otherNames: ['Auto', 'Automobile', 'Automobiles'] },
  { key: 'energy', label: 'Energy', naics: '22', otherNames: ['Oil and gas', 'Renewable energy', 'Power'] },
  { key: 'agritech', label: 'Agriculture and agritech', naics: '11', otherNames: ['Agriculture', 'Agritech', 'Farming'] },
  { key: 'government', label: 'Government and public sector', naics: '92', otherNames: ['Government', 'Public sector', 'PSU'] },
  { key: 'nonprofit', label: 'Nonprofit', naics: '81', otherNames: ['NGO', 'Non-profit', 'Non profit', 'Not for profit', 'Charity'] },
];
const codes = new Set(sectors.map((s) => s.code));
for (const e of everyday) if (!codes.has(e.naics)) throw new Error(`${e.label}: no sector ${e.naics}`);

const file = { _about: 'Industries: NAICS 2022 sectors (US Census Bureau) and everyday names that point to them. Written by reference-data/industries.mjs.', version: 'naics-2022.1', sectors, everyday };
const body = `${JSON.stringify(file, null, 1)}\n`;
writeFileSync(path.join(OUT, 'industries.json'), body);

const manifestFile = path.join(OUT, 'manifest.json');
const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
const entry = {
  id: 'industries',
  file: 'industries.json',
  version: file.version,
  takenOn: new Date().toISOString().slice(0, 10),
  rows: sectors.length + everyday.length,
  checksum: `sha256:${createHash('sha256').update(body).digest('hex')}`,
  source: { name: 'NAICS 2022, US Census Bureau', url: 'https://www.census.gov/naics/', version: '2022', licence: 'Public domain (US government work)', licenceUrl: 'https://www.usa.gov/government-copyright' },
  credit: 'Industry sectors from the North American Industry Classification System (NAICS) 2022, US Census Bureau.',
  name: 'Industries',
  description: 'The industry list on leads, customers, vendors, territories and lead assignment rules: the NAICS sectors and everyday names that point to them. Each workspace can add, rename and switch off industries on Pick lists.',
  fileOnly: true,
  notes: 'The 20 two-digit NAICS 2022 sectors, read from the naicsjs package (MIT), which carries the Census Bureau table, because census.gov could not be reached when the file was built. The everyday names and their other names are Autrium’s own. ISIC Rev. 5 was not used: its terms of use could not be checked.',
};
manifest.dataSets = [...manifest.dataSets.filter((d) => d.id !== entry.id), entry];
writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`industries: ${sectors.length} sectors, ${everyday.length} everyday names`);
