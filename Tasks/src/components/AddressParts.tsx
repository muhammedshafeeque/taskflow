/**
 * AUT-363: country, PIN/ZIP code, city and state for a customer's or vendor's address. Typing the postal code
 * suggests the city and state where the country's postal codes are loaded (AUT-260); the address saves either way.
 */
import PostalCodeField from './PostalCodeField';
import { findCountry, useCountries } from './placesData';
import type { AddressPartsValue } from './addressPartsValue';

export default function AddressParts({
  token,
  value,
  onChange,
  inputClass,
  labelClass = 'text-[color:var(--text-muted)]',
}: {
  token: string | null | undefined;
  value: AddressPartsValue;
  onChange: (next: AddressPartsValue) => void;
  inputClass: string;
  labelClass?: string;
}) {
  const countries = useCountries(token);
  const code = findCountry(countries, value.country)?.iso2 ?? '';
  const set = (patch: Partial<AddressPartsValue>) => {
    const next = { ...value, ...patch };
    onChange({ ...next, countryCode: findCountry(countries, next.country)?.iso2 ?? '' });
  };
  return (
    <div className="grid grid-cols-2 gap-2 text-xs">
      <label className="block space-y-1">
        <span className={labelClass}>Country</span>
        <input list="address-parts-countries" value={value.country} onChange={(e) => set({ country: e.target.value })} className={inputClass} placeholder="India" />
        <datalist id="address-parts-countries">
          {countries.map((c) => (
            <option key={c.iso2} value={c.name} />
          ))}
        </datalist>
      </label>
      <div className="block space-y-1">
        <span className={labelClass}>PIN / ZIP code</span>
        <PostalCodeField
          token={token}
          country={code}
          value={value.postalCode}
          inputClass={inputClass}
          onChange={(postalCode) => set({ postalCode })}
          onPick={(p) => set({ city: p.place, ...(p.region ? { state: p.region } : {}) })}
        />
      </div>
      <label className="block space-y-1">
        <span className={labelClass}>City</span>
        <input value={value.city} onChange={(e) => set({ city: e.target.value })} className={inputClass} />
      </label>
      <label className="block space-y-1">
        <span className={labelClass}>State or region</span>
        <input value={value.state} onChange={(e) => set({ state: e.target.value })} className={inputClass} />
      </label>
    </div>
  );
}
