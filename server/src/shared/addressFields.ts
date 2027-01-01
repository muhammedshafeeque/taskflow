/**
 * AUT-363: the parts of a customer's or vendor's address that PIN/ZIP suggestions fill: postal code, city, state and
 * country (two-letter code). The full address stays in `billingAddress` as typed; these are kept beside it. Any part
 * may be left empty, and an unknown postal code still saves.
 */
import { ApiError } from '../utils/ApiError';

export const ADDRESS_PART_KEYS = ['billingPostalCode', 'billingCity', 'billingState', 'billingCountry'] as const;
type Part = (typeof ADDRESS_PART_KEYS)[number];

/** The address parts present in `input`, cleaned: undefined when not sent, null to clear. */
export function addressParts(input: Record<string, unknown>): Partial<Record<Part, string | null>> {
  const out: Partial<Record<Part, string | null>> = {};
  for (const k of ADDRESS_PART_KEYS) {
    if (input[k] === undefined) continue;
    const v = String(input[k] ?? '').trim();
    if (k === 'billingCountry') {
      if (v && !/^[A-Za-z]{2}$/.test(v)) throw new ApiError(400, 'Country must be a two-letter code, like IN or US');
      out[k] = v ? v.toUpperCase() : null;
    } else if (k === 'billingPostalCode') {
      if (v.length > 20) throw new ApiError(400, 'Postal code is too long');
      out[k] = v ? v.toUpperCase() : null;
    } else out[k] = v ? v.slice(0, 120) : null;
  }
  return out;
}
