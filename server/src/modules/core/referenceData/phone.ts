/**
 * Phone numbers (AUT-261): one helper that reads a number the way people type it and gives its international
 * form (E.164, "+919876543210"), from the numbering plans shipped in lists/phonePlans.json (Google libphonenumber
 * data, rebuilt by reference-data/phone.mjs). No database and no network.
 *
 * Records keep what people typed and save the international form beside it. Nothing is ever refused here: a
 * number that can't be read, a short internal number or one with an extension still saves, with a warning.
 */
import plansFile from './lists/phonePlans.json';
import countriesFile from './lists/countries.json';
import { resolveCountry } from './places';

export interface PhonePlan {
  iso2: string;
  callingCode: string;
  main?: boolean;
  internationalPrefix?: string;
  nationalPrefix?: string;
  nationalPrefixForParsing?: string;
  nationalPrefixTransformRule?: string;
  leadingDigits?: string;
  pattern: string;
  mobilePattern?: string;
  lengths: number[];
}

export interface PhoneReading {
  /** International form, e.g. +919876543210; null when the number could not be read for certain. */
  e164: string | null;
  /** Country the number belongs to. */
  country: string | null;
  callingCode: string | null;
  nationalNumber: string | null;
  extension: string | null;
  valid: boolean;
  /** A gentle note for the person: the number still saves. */
  warning: string | null;
}

const plans = (plansFile.rows as unknown as PhonePlan[]).map((p) => ({
  ...p,
  full: new RegExp(`^(?:${p.pattern})$`),
  mobile: p.mobilePattern ? new RegExp(`^(?:${p.mobilePattern})$`) : null,
  leading: p.leadingDigits ? new RegExp(`^(?:${p.leadingDigits})`) : null,
  prefixForParsing: p.nationalPrefixForParsing ? new RegExp(`^(?:${p.nationalPrefixForParsing})`) : null,
  internationalPrefixRx: p.internationalPrefix ? new RegExp(`^(?:${p.internationalPrefix})`) : null,
}));
type Plan = (typeof plans)[number];

const planByCountry = new Map<string, Plan>(plans.map((p) => [p.iso2, p]));
const plansByCode = new Map<string, Plan[]>();
for (const p of plans) plansByCode.set(p.callingCode, [...(plansByCode.get(p.callingCode) ?? []), p]);
for (const list of plansByCode.values()) list.sort((a, b) => Number(!!b.main) - Number(!!a.main));

const countryNames = new Map((countriesFile.rows as unknown as Array<{ iso2: string; name: string }>).map((c) => [c.iso2, c.name]));

/** The numbering plan of a country given as a code, name or other name ("UAE"). */
export function phonePlanOf(country: unknown): PhonePlan | null {
  const iso2 = resolveCountry(country)?.iso2 ?? String(country ?? '').trim().toUpperCase();
  return planByCountry.get(iso2) ?? null;
}

/** Calling codes for the phone field's country picker, by country name. */
export function callingCodes(): Array<{ iso2: string; name: string; callingCode: string }> {
  return plans
    .map((p) => ({ iso2: p.iso2, name: countryNames.get(p.iso2) ?? p.iso2, callingCode: p.callingCode }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

// Arabic-Indic and Eastern Arabic-Indic digits, and full-width digits, read as 0–9.
const DIGIT_FORMS: Array<[number, number]> = [
  [0x0660, 0x0669],
  [0x06f0, 0x06f9],
  [0xff10, 0xff19],
  [0x0966, 0x096f],
];
function asciiDigits(s: string): string {
  return s.replace(/[\u0660-\u0669\u06f0-\u06f9\uff10-\uff19\u0966-\u096f]/g, (ch) => {
    const c = ch.charCodeAt(0);
    const range = DIGIT_FORMS.find(([lo, hi]) => c >= lo && c <= hi);
    return range ? String(c - range[0]) : ch;
  });
}

const EXTENSION = /(?:[\s,;]*(?:ext\.?|extn\.?|extension|x|#|доб\.?)\s*[:.]?\s*(\d{1,7}))$/i;
const SHORTEST = 6;
const LONGEST = 17;

const result = (r: Partial<PhoneReading>): PhoneReading => ({
  e164: null,
  country: null,
  callingCode: null,
  nationalNumber: null,
  extension: null,
  valid: false,
  warning: null,
  ...r,
});

/** The national numbers a national form may stand for, after its national prefix ("0", or "1" in the US). */
function nationalCandidates(plan: Plan, digits: string): string[] {
  const out: string[] = [];
  if (plan.prefixForParsing) {
    const m = plan.prefixForParsing.exec(digits);
    if (m && m[0].length) {
      const rest = digits.slice(m[0].length);
      if (plan.nationalPrefixTransformRule && m.length > 1 && m[1] !== undefined) {
        out.push(plan.nationalPrefixTransformRule.replace(/\$(\d)/g, (_x, n: string) => m[Number(n)] ?? '') + rest);
      }
      out.push(rest);
    }
  } else if (plan.nationalPrefix && digits.startsWith(plan.nationalPrefix)) {
    out.push(digits.slice(plan.nationalPrefix.length));
  }
  out.push(digits);
  return [...new Set(out)].filter(Boolean);
}

/** The plan among those sharing a calling code that a national number belongs to (+1 is the US, Canada and more). */
function planForNumber(code: string, nsn: string, preferred?: Plan | null): Plan | null {
  const list = plansByCode.get(code) ?? [];
  if (preferred && preferred.callingCode === code && preferred.full.test(nsn)) return preferred;
  const byLeading = list.find((p) => p.leading?.test(nsn) && p.full.test(nsn));
  if (byLeading) return byLeading;
  if (list.length > 1) {
    const byMobile = list.find((p) => p.mobile?.test(nsn));
    if (byMobile) return byMobile;
  }
  return list.find((p) => p.full.test(nsn)) ?? null;
}

/** Read an international number from its digits after "+" or the international prefix. */
function readInternational(digits: string, preferred: Plan | null, extension: string | null): PhoneReading {
  for (const len of [1, 2, 3]) {
    const code = digits.slice(0, len);
    if (!plansByCode.has(code)) continue;
    let nsn = digits.slice(len);
    let plan = planForNumber(code, nsn, preferred);
    // "+91 0 98765 43210": a national prefix typed after the country code.
    if (!plan) {
      for (const p of plansByCode.get(code) ?? []) {
        const c = nationalCandidates(p, nsn).find((n) => p.full.test(n));
        if (c) {
          plan = p;
          nsn = c;
          break;
        }
      }
    }
    if (plan) return result({ e164: `+${code}${nsn}`, country: plan.iso2, callingCode: code, nationalNumber: nsn, extension, valid: true });
    const any = plansByCode.get(code)![0];
    return result({
      country: any.iso2,
      callingCode: code,
      nationalNumber: nsn,
      extension,
      warning: `This doesn't look like a complete ${countryNames.get(any.iso2) ?? ''} number (+${code}). Check the digits.`.replace('  ', ' '),
    });
  }
  return result({ extension, warning: "The country code after + isn't one we know. Check the number." });
}

/**
 * Read a phone number as people type it. `defaultCountry` (code or name) is used when the number has no country
 * code: the record's country first, then the company's.
 */
export function readPhone(input: unknown, defaultCountry?: unknown): PhoneReading {
  let raw = asciiDigits(String(input ?? '')).trim();
  if (!raw) return result({});
  let extension: string | null = null;
  const ext = EXTENSION.exec(raw);
  if (ext && raw.slice(0, ext.index).replace(/\D/g, '').length >= SHORTEST) {
    extension = ext[1];
    raw = raw.slice(0, ext.index).trim();
  }
  // "+44 (0)20 7946 0958": the bracketed national prefix isn't dialled from abroad.
  const plus = /^\+/.test(raw) || /^\(\s*\+/.test(raw);
  if (plus) raw = raw.replace(/\(\s*0\s*\)/g, '');
  if (/[a-z]{2,}/i.test(raw.replace(/ext|extn|extension/gi, ''))) {
    return result({ extension, warning: 'This has letters in it, so it was saved as typed. Check the number.' });
  }
  const digits = raw.replace(/\D/g, '');
  const plan = defaultCountry ? planByCountry.get(resolveCountry(defaultCountry)?.iso2 ?? String(defaultCountry).toUpperCase()) ?? null : null;
  if (digits.length < SHORTEST) {
    return result({ extension, warning: 'This looks like a short or internal number, so it was saved as typed.' });
  }
  if (digits.length > LONGEST) return result({ extension, warning: 'This has more digits than a phone number can have. Check the number.' });
  if (plus) return readInternational(digits, plan, extension);

  // Dialled with the international prefix, like "00971 50 123 4567" or, from the US, "011 44…".
  const intl = plan?.internationalPrefixRx?.exec(digits) ?? (/^00/.exec(digits) as RegExpExecArray | null);
  if (intl && intl[0].length && digits.length - intl[0].length >= SHORTEST) {
    const r = readInternational(digits.slice(intl[0].length), plan, extension);
    if (r.valid || !plan) return r;
  }
  if (!plan) {
    return result({ extension, warning: 'Add the country code (for example +91) so this number can be used for calls and WhatsApp.' });
  }
  const nsn = nationalCandidates(plan, digits).find((n) => plan.full.test(n));
  if (nsn) return result({ e164: `+${plan.callingCode}${nsn}`, country: plan.iso2, callingCode: plan.callingCode, nationalNumber: nsn, extension, valid: true });
  // People often leave out the "+" but type the country code: "971501234567".
  if (digits.startsWith(plan.callingCode)) {
    const rest = digits.slice(plan.callingCode.length);
    if (plan.full.test(rest)) return result({ e164: `+${plan.callingCode}${rest}`, country: plan.iso2, callingCode: plan.callingCode, nationalNumber: rest, extension, valid: true });
  }
  const name = countryNames.get(plan.iso2) ?? plan.iso2;
  return result({
    country: plan.iso2,
    callingCode: plan.callingCode,
    extension,
    warning: `This doesn't look like a ${name} number. If it's from another country, start it with + and the country code.`,
  });
}

/** Just the international form, or undefined: what records save beside the typed number. */
export function phoneE164(input: unknown, defaultCountry?: unknown): string | undefined {
  return readPhone(input, defaultCountry).e164 ?? undefined;
}

/** Digits of the international form without "+", as WhatsApp's API takes them. */
export function whatsappDigits(input: unknown, defaultCountry?: unknown): string | undefined {
  return phoneE164(input, defaultCountry)?.slice(1);
}
