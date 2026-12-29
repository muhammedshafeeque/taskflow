#!/usr/bin/env node
/**
 * Writes the starter tax rules Autrium ships (AUT-267): a small hand-kept list per country, each rate with the
 * official page it was read from and the day it was checked. No public data set covers these countries, and the EU's
 * VAT service says it is not a legal reference, so the list stays short and every rate names its source.
 *
 *   node reference-data/taxRules.mjs
 *
 * Nothing is added to a workspace automatically: an administrator ticks the ones to add on the tax rules page, and
 * is asked to check them with their accountant. To change a rate, edit RULES below (new rule, new validFrom, set
 * validTo on the old one) and run the script again.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(here, '../src/modules/core/referenceData/lists');

const INDIA = 'https://www.pib.gov.in/PressReleasePage.aspx?PRID=2163555';
const UK = 'https://www.gov.uk/vat-rates';
const UAE = 'https://u.ae/en/information-and-services/finance-and-investment/taxation/vat/valueaddedtaxvat';
const KSA = 'https://zatca.gov.sa/en/RulesRegulations/VAT/Pages/About-Vat.aspx';
const CHECKED = '2026-12-29';

const RULES = [
  // India: two main rates from 22 September 2025 (56th GST Council). Within a state the tax is split into CGST and
  // SGST; between states it is IGST.
  { key: 'in_gst_18', country: 'IN', name: 'GST 18%', code: 'GST18', rate: 18, components: [{ name: 'CGST', rate: 9 }, { name: 'SGST', rate: 9 }], jurisdiction: 'Within the state', validFrom: '2025-09-22', note: 'Standard rate', source: INDIA },
  { key: 'in_igst_18', country: 'IN', name: 'IGST 18%', code: 'IGST18', rate: 18, components: [{ name: 'IGST', rate: 18 }], jurisdiction: 'Between states', validFrom: '2025-09-22', note: 'Standard rate', source: INDIA },
  { key: 'in_gst_5', country: 'IN', name: 'GST 5%', code: 'GST5', rate: 5, components: [{ name: 'CGST', rate: 2.5 }, { name: 'SGST', rate: 2.5 }], jurisdiction: 'Within the state', validFrom: '2025-09-22', note: 'Merit rate', source: INDIA },
  { key: 'in_igst_5', country: 'IN', name: 'IGST 5%', code: 'IGST5', rate: 5, components: [{ name: 'IGST', rate: 5 }], jurisdiction: 'Between states', validFrom: '2025-09-22', note: 'Merit rate', source: INDIA },
  { key: 'in_gst_40', country: 'IN', name: 'GST 40%', code: 'GST40', rate: 40, components: [{ name: 'CGST', rate: 20 }, { name: 'SGST', rate: 20 }], jurisdiction: 'Within the state', validFrom: '2025-09-22', note: 'Special rate for a few goods and services', source: INDIA },
  { key: 'in_igst_40', country: 'IN', name: 'IGST 40%', code: 'IGST40', rate: 40, components: [{ name: 'IGST', rate: 40 }], jurisdiction: 'Between states', validFrom: '2025-09-22', note: 'Special rate for a few goods and services', source: INDIA },
  // United Kingdom
  { key: 'gb_vat_20', country: 'GB', name: 'VAT 20%', code: 'VAT20', rate: 20, note: 'Standard rate, most goods and services', source: UK },
  { key: 'gb_vat_5', country: 'GB', name: 'VAT 5%', code: 'VAT5', rate: 5, note: 'Reduced rate, some goods and services', source: UK },
  { key: 'gb_vat_0', country: 'GB', name: 'VAT 0%', code: 'VAT0', rate: 0, note: 'Zero rate, zero-rated goods and services', source: UK },
  // United Arab Emirates
  { key: 'ae_vat_5', country: 'AE', name: 'VAT 5%', code: 'VAT5', rate: 5, validFrom: '2018-01-01', note: 'Standard rate', source: UAE },
  // Saudi Arabia
  { key: 'sa_vat_15', country: 'SA', name: 'VAT 15%', code: 'VAT15', rate: 15, validFrom: '2020-07-01', note: 'Standard rate', source: KSA },
];

for (const r of RULES) {
  const sum = (r.components ?? []).reduce((s, c) => s + c.rate, 0);
  if (r.components && Math.abs(sum - r.rate) > 0.001) throw new Error(`${r.key}: parts add up to ${sum}, not ${r.rate}`);
  r.checkedOn = CHECKED;
}
const version = `tax-rules-${CHECKED}`;
const body = `${JSON.stringify({ _about: 'Starter tax rules written by reference-data/taxRules.mjs. Each rate names the official page it was read from and the day it was checked.', version, rules: RULES }, null, 1)}\n`;
writeFileSync(path.join(OUT, 'taxRules.json'), body);

const manifestFile = path.join(OUT, 'manifest.json');
const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
const entry = {
  id: 'taxRules',
  file: 'taxRules.json',
  version,
  takenOn: CHECKED,
  rows: RULES.length,
  checksum: `sha256:${createHash('sha256').update(body).digest('hex')}`,
  source: { name: 'Official tax authority pages (one per rate)', url: 'https://github.com/muhammedshafeeque/taskflow/blob/whatsap-auto-bot/server/reference-data/taxRules.mjs', version: CHECKED, licence: 'Facts from government pages, kept by hand' },
  credit: 'Starter tax rates read from the Press Information Bureau (India), GOV.UK, the UAE government portal and ZATCA (Saudi Arabia).',
  name: 'Starter tax rules',
  description: 'Standard GST and VAT rates for India, the United Kingdom, the UAE and Saudi Arabia, offered under Add standard taxes. Nothing is added unless an administrator ticks it.',
  fileOnly: true,
  notes: 'Each rate links to the page it was read from, with the date checked. Not tax advice: check with your accountant. Other countries are not in the list yet.',
};
manifest.dataSets = [...manifest.dataSets.filter((d) => d.id !== entry.id), entry];
writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`taxRules: ${RULES.length} rules`);
