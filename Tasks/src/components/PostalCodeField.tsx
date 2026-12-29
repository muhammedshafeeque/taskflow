/**
 * Postal code field (AUT-260): typing a PIN or ZIP code suggests the city and state it covers, where the country's
 * postal codes are loaded (Core → Standard lists). The person picks a suggestion or keeps typing; an address
 * always saves, whether or not the code is known.
 */
import { useEffect, useRef, useState } from 'react';
import { coreApi, type PostalSuggestion } from '../lib/api';

export default function PostalCodeField({
  token,
  country,
  value,
  disabled,
  inputClass,
  placeholder,
  onChange,
  onPick,
}: {
  token: string | null | undefined;
  /** Two-letter code of the address's country. */
  country: string;
  value: string;
  disabled?: boolean;
  inputClass: string;
  placeholder?: string;
  onChange: (value: string) => void;
  onPick: (place: PostalSuggestion) => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [found, setFound] = useState<{ key: string; places: PostalSuggestion[] }>({ key: '', places: [] });
  const [open, setOpen] = useState(false);
  const key = `${country}:${value.trim().toUpperCase()}`;

  useEffect(() => {
    if (!token || !/^[A-Z]{2}$/.test(country) || value.trim().length < 3) return;
    let live = true;
    const t = setTimeout(() => {
      void coreApi.lookupPostalCode(token, country, value.trim()).then((r) => live && setFound({ key, places: r.success && r.data ? r.data.places : [] }));
    }, 300);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [token, country, value, key]);

  useEffect(() => {
    const onDoc = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, []);

  // Suggestions for an earlier code are not shown for the one typed now.
  const places = found.key === key ? found.places : [];
  return (
    <div ref={rootRef} className="relative min-w-0">
      <input
        value={value}
        disabled={disabled}
        autoComplete="postal-code"
        placeholder={placeholder}
        className={inputClass}
        onChange={(e) => {
          onChange(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
      />
      {open && !disabled && places.length > 0 && (
        <ul role="listbox" className="absolute z-30 left-0 right-0 mt-1 max-h-56 overflow-auto rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-elevated)] shadow-lg py-1">
          {places.map((p, i) => (
            <li key={`${p.code}-${p.place}-${i}`} role="option" aria-selected={false}>
              <button
                type="button"
                className="w-full text-left px-3 py-2 text-sm hover:bg-[color:var(--bg-page)] text-[color:var(--text-primary)]"
                onMouseDown={(e) => {
                  e.preventDefault();
                  onPick(p);
                  setOpen(false);
                }}
              >
                {p.place}
                <span className="text-[color:var(--text-muted)]">{[p.district, p.region].filter(Boolean).length ? `, ${[p.district, p.region].filter(Boolean).join(', ')}` : ''}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
