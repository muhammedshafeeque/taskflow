/** AUT-363: the address parts edited by AddressParts, and how they map to an account's saved fields. */
/** `country` is what was typed (a name or code); `countryCode` the two-letter code it stands for, when known. */
export type AddressPartsValue = { country: string; countryCode: string; postalCode: string; city: string; state: string };
export const emptyAddressParts: AddressPartsValue = { country: '', countryCode: '', postalCode: '', city: '', state: '' };

/** From an account's saved fields. */
export function addressPartsOf(a: { billingCountry?: string | null; billingPostalCode?: string | null; billingCity?: string | null; billingState?: string | null }): AddressPartsValue {
  return { country: a.billingCountry ?? '', countryCode: a.billingCountry ?? '', postalCode: a.billingPostalCode ?? '', city: a.billingCity ?? '', state: a.billingState ?? '' };
}

/** To the fields the server saves; the country goes as its two-letter code, or empty when it isn't a known country. */
export function addressPartsBody(v: AddressPartsValue) {
  const code = v.countryCode || (/^[A-Za-z]{2}$/.test(v.country.trim()) ? v.country.trim().toUpperCase() : '');
  return { billingCountry: code, billingPostalCode: v.postalCode.trim(), billingCity: v.city.trim(), billingState: v.state.trim() };
}
