/**
 * IBAN check by country (AUT-271): country, then length, then layout, then check digits, each with its own message,
 * from the formats of SWIFT's IBAN Registry (reference-data/iban.mjs). No BIC directory: it has its own terms.
 */
import file from '../core/referenceData/lists/iban.json';

type Spec = { length: number; bban: string; bank?: [number, number]; branch?: [number, number]; sepa?: boolean };
const data = file as unknown as { version: string; countries: Record<string, Spec>; examples: Record<string, string> };
export const IBAN_EXAMPLES = data.examples;
const patterns = new Map(Object.entries(data.countries).map(([cc, s]) => [cc, new RegExp(s.bban)]));

const region = (() => {
  try {
    return new Intl.DisplayNames(['en'], { type: 'region' });
  } catch {
    return null;
  }
})();
const countryName = (cc: string) => region?.of(cc) ?? cc;

export const cleanIban = (s: unknown) => String(s ?? '').toUpperCase().replace(/[\s-]/g, '');
/** Groups of four, as IBANs are written. */
export const groupIban = (s: string) => cleanIban(s).replace(/(.{4})(?=.)/g, '$1 ');

function mod97(iban: string): boolean {
  const digits = (iban.slice(4) + iban.slice(0, 4)).replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let rem = 0;
  for (const ch of digits) rem = (rem * 10 + Number(ch)) % 97;
  return rem === 1;
}

export type IbanCheck =
  | { ok: true; iban: string; country: string; bankCode?: string; branchCode?: string }
  | { ok: false; iban: string; reason: 'shape' | 'country' | 'length' | 'layout' | 'check_digits'; message: string; country?: string; expectedLength?: number };

/** Does the country use IBAN? */
export const usesIban = (cc: unknown) => data.countries[String(cc ?? '').toUpperCase()] !== undefined;

export function checkIban(raw: unknown): IbanCheck {
  const iban = cleanIban(raw);
  if (!/^[A-Z]{2}[0-9]{2}[A-Z0-9]+$/.test(iban)) return { ok: false, iban, reason: 'shape', message: 'An IBAN starts with a two-letter country code and two check digits, like GB29 NWBK 6016 1331 9268 19' };
  const cc = iban.slice(0, 2);
  const spec = data.countries[cc];
  if (!spec) return { ok: false, iban, reason: 'country', country: cc, message: `${countryName(cc)} (${cc}) does not use IBAN. Give the account number and the local bank code instead` };
  const name = countryName(cc);
  if (iban.length !== spec.length) {
    return { ok: false, iban, reason: 'length', country: cc, expectedLength: spec.length, message: `An IBAN from ${name} has ${spec.length} characters; this one has ${iban.length}` };
  }
  const bban = iban.slice(4);
  if (!patterns.get(cc)!.test(bban)) {
    return { ok: false, iban, reason: 'layout', country: cc, message: `That doesn't match the layout of an IBAN from ${name}: check for a letter where a digit should be, or the other way round` };
  }
  if (!mod97(iban)) return { ok: false, iban, reason: 'check_digits', country: cc, message: 'That IBAN is not valid: the check digits don’t match, so a character is probably mistyped' };
  return {
    ok: true,
    iban,
    country: cc,
    ...(spec.bank ? { bankCode: bban.slice(spec.bank[0], spec.bank[1]) } : {}),
    ...(spec.branch ? { branchCode: bban.slice(spec.branch[0], spec.branch[1]) } : {}),
  };
}
