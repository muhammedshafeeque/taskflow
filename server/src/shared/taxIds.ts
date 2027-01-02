/**
 * Tax ID formats by country (AUT-268): the local name, an example, the pattern and, where one exists, the check digit
 * rule. Shared by the server and the web app. It checks the format only; looking a number up on a government service
 * is a different feature. Countries without a rule accept any text.
 *
 * The rules are written from the public descriptions of each format; python-stdnum (LGPL) was used only to compare
 * results, and none of its code is copied.
 */

export interface TaxIdRule {
  country: string;
  /** What the number is called there: GSTIN, TRN, VAT number… */
  label: string;
  example: string;
  /** Spaces, dots and dashes are ignored; letters are compared in capitals. */
  pattern: RegExp;
  /** Extra check (check digits). */
  check?: (id: string) => boolean;
  /** A country prefix that may be left out, e.g. "DE" on a German VAT number. */
  prefix?: string;
}

const ALNUM = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** GSTIN check character: mod 36 over the first 14 characters, factors 1 and 2 alternating. */
export function gstinCheckChar(first14: string): string {
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const v = ALNUM.indexOf(first14[i]) * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(v / 36) + (v % 36);
  }
  return ALNUM[(36 - (sum % 36)) % 36];
}

/** UK VAT: the 9-digit number passes the weighted mod 97 check (either the old or the 2010 "9755" form). */
function gbVatOk(id: string): boolean {
  const n = id.replace(/^GB/, '');
  if (!/^\d{9}(\d{3})?$/.test(n)) return /^(GD[0-4]\d{2}|HA[5-9]\d{2})$/.test(n);
  const d = n.slice(0, 9).split('').map(Number);
  const sum = [8, 7, 6, 5, 4, 3, 2].reduce((s, w, i) => s + w * d[i], 0) + Number(n.slice(7, 9));
  return sum % 97 === 0 || (sum + 55) % 97 === 0;
}

const eu = (country: string, prefix: string, body: string, example: string): TaxIdRule => ({
  country,
  label: 'VAT number',
  example,
  pattern: new RegExp(`^(${prefix})?${body}$`),
  prefix,
});

export const TAX_ID_RULES: TaxIdRule[] = [
  {
    country: 'IN',
    label: 'GSTIN',
    example: '27AAPFU0939F1ZV',
    pattern: /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z][A-Z][0-9A-Z]$/,
    check: (id) => gstinCheckChar(id.slice(0, 14)) === id[14],
  },
  { country: 'AE', label: 'TRN', example: '100123456700003', pattern: /^\d{15}$/ },
  { country: 'SA', label: 'VAT number', example: '310123456700003', pattern: /^3\d{13}3$/ },
  { country: 'GB', label: 'VAT number', example: 'GB980780684', pattern: /^(GB)?(\d{9}|\d{12}|GD\d{3}|HA\d{3})$/, prefix: 'GB', check: gbVatOk },
  { country: 'US', label: 'EIN', example: '12-3456789', pattern: /^\d{9}$/ },
  eu('AT', 'ATU', '\\d{8}', 'ATU12345678'),
  eu('BE', 'BE', '[01]\\d{9}', 'BE0123456789'),
  eu('BG', 'BG', '\\d{9,10}', 'BG123456789'),
  eu('CY', 'CY', '\\d{8}[A-Z]', 'CY12345678L'),
  eu('CZ', 'CZ', '\\d{8,10}', 'CZ12345678'),
  eu('DE', 'DE', '\\d{9}', 'DE123456789'),
  eu('DK', 'DK', '\\d{8}', 'DK12345678'),
  eu('EE', 'EE', '\\d{9}', 'EE123456789'),
  eu('GR', 'EL', '\\d{9}', 'EL123456789'),
  eu('ES', 'ES', '[A-Z0-9]\\d{7}[A-Z0-9]', 'ESX1234567X'),
  eu('FI', 'FI', '\\d{8}', 'FI12345678'),
  eu('FR', 'FR', '[A-HJ-NP-Z0-9]{2}\\d{9}', 'FR12345678901'),
  eu('HR', 'HR', '\\d{11}', 'HR12345678901'),
  eu('HU', 'HU', '\\d{8}', 'HU12345678'),
  eu('IE', 'IE', '(\\d{7}[A-W][A-I]?|\\d[A-Z+*]\\d{5}[A-W])', 'IE1234567WA'),
  eu('IT', 'IT', '\\d{11}', 'IT12345678901'),
  eu('LT', 'LT', '(\\d{9}|\\d{12})', 'LT123456789'),
  eu('LU', 'LU', '\\d{8}', 'LU12345678'),
  eu('LV', 'LV', '\\d{11}', 'LV12345678901'),
  eu('MT', 'MT', '\\d{8}', 'MT12345678'),
  eu('NL', 'NL', '\\d{9}B\\d{2}', 'NL123456789B01'),
  eu('PL', 'PL', '\\d{10}', 'PL1234567890'),
  eu('PT', 'PT', '\\d{9}', 'PT123456789'),
  eu('RO', 'RO', '\\d{2,10}', 'RO1234567890'),
  eu('SE', 'SE', '\\d{10}01', 'SE123456789001'),
  eu('SI', 'SI', '\\d{8}', 'SI12345678'),
  eu('SK', 'SK', '\\d{10}', 'SK1234567890'),
];

export const taxIdRule = (country: unknown): TaxIdRule | undefined => TAX_ID_RULES.find((r) => r.country === String(country ?? '').toUpperCase());

/** What a tax ID field is called in a country ("Tax ID" where there is no rule). */
export const taxIdLabel = (country: unknown) => taxIdRule(country)?.label ?? 'Tax ID';

export const cleanTaxId = (v: unknown) => String(v ?? '').toUpperCase().replace(/[\s.\-/]/g, '');

export interface TaxIdCheck {
  ok: boolean;
  /** Why it looks wrong, in a sentence. */
  problem?: string;
  label: string;
}

/**
 * Check a tax ID's format for a country. For a GSTIN, `gstStateCode` (the company's state number) is compared with
 * the number's first two digits. A country without a rule accepts any text.
 */
/**
 * AUT-360: GST state numbers that GSTINs of a state may also start with. Dadra and Nagar Haveli and Daman and Diu
 * (IN-DH) is 26, but the GSTN state code list still has 25 for Daman and Diu, so GSTINs issued there before the 2020
 * merger start with 25.
 */
const GST_ALSO_ACCEPTED: Record<string, string[]> = { '26': ['25'] };

export function checkTaxId(country: unknown, value: unknown, opts: { gstStateCode?: string | null } = {}): TaxIdCheck {
  const rule = taxIdRule(country);
  const id = cleanTaxId(value);
  if (!rule || !id) return { ok: true, label: taxIdLabel(country) };
  if (!rule.pattern.test(id)) return { ok: false, label: rule.label, problem: `This doesn't look like a ${rule.label}. It should look like ${rule.example}.` };
  if (rule.check && !rule.check(id)) return { ok: false, label: rule.label, problem: `This ${rule.label} has a typing mistake: its check character doesn't match.` };
  if (rule.country === 'IN' && opts.gstStateCode) {
    const state = opts.gstStateCode.padStart(2, '0');
    if (id.slice(0, 2) !== state && !(GST_ALSO_ACCEPTED[state] ?? []).includes(id.slice(0, 2))) {
      return { ok: false, label: rule.label, problem: `This GSTIN starts with ${id.slice(0, 2)}, but your state's GST number is ${state}.` };
    }
  }
  return { ok: true, label: rule.label };
}

/**
 * AUT-366: the same check for the tax registrations on vendors, customers and legal entities. A registration is
 * checked when its kind has one country (GSTIN India, EIN US, TRN UAE) or it is a VAT number of a country with a rule.
 * Kinds without a rule here (PAN, TIN, other) keep their own checks.
 */
const KIND_COUNTRY: Record<string, string> = { GSTIN: 'IN', EIN: 'US', TRN: 'AE' };

export type TaxIdProblem = { number: string; label: string; problem: string };

export function taxRegistrationProblems(
  list: Array<{ kind?: string; type?: string; number: string; country?: string | null }>,
  opts: { country?: string | null; gstStateCode?: string | null } = {}
): TaxIdProblem[] {
  const out: TaxIdProblem[] = [];
  for (const r of list) {
    const kind = String(r.kind ?? r.type ?? '').toUpperCase();
    const country = KIND_COUNTRY[kind] ?? (kind === 'VAT' ? String(r.country || opts.country || '').toUpperCase() : '');
    if (!country) continue;
    const rule = taxIdRule(country);
    // Only a rule for this kind of number: a country's rule is for its main tax ID.
    if (!rule || (kind !== 'VAT' && KIND_COUNTRY[kind] !== rule.country) || (kind === 'VAT' && !/VAT/i.test(rule.label))) continue;
    const check = checkTaxId(country, r.number, { gstStateCode: country === 'IN' && opts.country === 'IN' ? opts.gstStateCode : undefined });
    if (!check.ok) out.push({ number: cleanTaxId(r.number), label: check.label, problem: check.problem ?? 'This tax ID looks wrong.' });
  }
  return out;
}
