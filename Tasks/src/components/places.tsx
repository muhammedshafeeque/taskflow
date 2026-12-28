/**
 * Country and region pickers (AUT-258, AUT-259). Records keep the text and, beside it, the code: these pickers
 * show names and hand back codes. A value that matches no code (typed before, or a country with no regions) is
 * kept and shown as it is.
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { FiX } from 'react-icons/fi';
import { coreApi, type CoreCountry, type CoreRegion } from '../lib/api';

/** Lower case, no accents, "&" as "and", "St." as "Saint" and punctuation dropped, as the server matches. */
export function placeKey(value: unknown): string {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[.,'’()]/g, ' ')
    .replace(/[\s_-]+/g, ' ')
    .trim()
    .replace(/^the /, '')
    .replace(/\bst\b/g, 'saint');
}

let countriesCache: Promise<CoreCountry[]> | null = null;
let cacheToken = '';

/** Every active country, loaded once per sign-in. Any member of the workspace may read them. */
export function useCountries(token: string | null | undefined): CoreCountry[] {
  const [rows, setRows] = useState<CoreCountry[]>([]);
  useEffect(() => {
    if (!token) return;
    if (!countriesCache || cacheToken !== token) {
      cacheToken = token;
      countriesCache = coreApi.listCountries(token, true).then((r) => (r.success && Array.isArray(r.data) ? r.data : []));
    }
    let live = true;
    void countriesCache.then((list) => live && setRows(list));
    return () => {
      live = false;
    };
  }, [token]);
  return rows;
}

/** The country a code, name or other name stands for. */
export function findCountry(countries: CoreCountry[], value: unknown): CoreCountry | undefined {
  const key = placeKey(value);
  if (!key) return undefined;
  return countries.find((c) => [c.iso2, c.iso3, c.name, ...(c.otherNames ?? [])].some((n) => n && placeKey(n) === key));
}

function scoreCountry(c: CoreCountry, q: string): number {
  const names = [c.name, ...(c.otherNames ?? [])].map(placeKey);
  if (placeKey(c.iso2) === q || placeKey(c.iso3) === q || names.includes(q)) return 100;
  if (names.some((n) => n.startsWith(q))) return 80;
  if (names.some((n) => n.includes(q))) return 50;
  return -1;
}

export function searchCountries(countries: CoreCountry[], text: string, limit = 12): CoreCountry[] {
  const q = placeKey(text);
  if (!q) return countries.slice(0, limit);
  return countries
    .map((c) => ({ c, s: scoreCountry(c, q) }))
    .filter((x) => x.s >= 0)
    .sort((a, b) => b.s - a.s || a.c.name.localeCompare(b.c.name))
    .slice(0, limit)
    .map((x) => x.c);
}

const listCls =
  'absolute z-30 left-0 right-0 mt-1 max-h-56 overflow-auto rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-elevated)] shadow-lg py-1';
const optionCls = (on: boolean) =>
  on
    ? 'w-full text-left px-3 py-2 text-sm bg-[color:var(--accent)]/15 text-[color:var(--text-primary)]'
    : 'w-full text-left px-3 py-2 text-sm hover:bg-[color:var(--bg-page)] text-[color:var(--text-primary)]';

/** A text box with suggestions under it; arrow keys move, Enter picks. Free text stays allowed. */
function Suggest<T>({
  value,
  items,
  label,
  keyOf,
  disabled,
  inputClass,
  placeholder,
  onChange,
  onPick,
  onEnterText,
  empty,
}: {
  value: string;
  items: T[];
  label: (item: T) => ReactNode;
  keyOf: (item: T) => string;
  disabled?: boolean;
  inputClass: string;
  placeholder?: string;
  onChange: (text: string) => void;
  onPick: (item: T) => void;
  /** Enter with nothing highlighted, e.g. to add typed text as it is. */
  onEnterText?: (text: string) => void;
  empty?: string;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const [highlightFor, setHighlightFor] = useState(items);
  if (highlightFor !== items) {
    setHighlightFor(items);
    setHighlight(0);
  }
  useEffect(() => {
    const onDoc = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, []);
  const pick = (item: T) => {
    onPick(item);
    setOpen(false);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (disabled) return;
    if (!open && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) return setOpen(true);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setHighlight((h) => Math.min(h + 1, Math.max(0, items.length - 1)));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setHighlight((h) => Math.max(h - 1, 0));
    } else if (e.key === 'Enter') {
      if (open && items[highlight]) {
        e.preventDefault();
        pick(items[highlight]);
      } else if (onEnterText && value.trim()) {
        e.preventDefault();
        onEnterText(value.trim());
      }
    } else if (e.key === 'Escape') setOpen(false);
  };
  return (
    <div ref={rootRef} className="relative min-w-0">
      <input
        value={value}
        disabled={disabled}
        autoComplete="off"
        role="combobox"
        aria-expanded={open}
        aria-autocomplete="list"
        placeholder={placeholder}
        className={inputClass}
        onChange={(e) => {
          onChange(e.target.value);
          setOpen(true);
        }}
        onFocus={() => !disabled && setOpen(true)}
        onKeyDown={onKeyDown}
      />
      {open && !disabled && items.length > 0 && (
        <ul role="listbox" className={listCls}>
          {items.map((item, i) => (
            <li key={keyOf(item)} role="option" aria-selected={i === highlight}>
              <button
                type="button"
                className={optionCls(i === highlight)}
                onMouseEnter={() => setHighlight(i)}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pick(item);
                }}
              >
                {label(item)}
              </button>
            </li>
          ))}
        </ul>
      )}
      {open && !disabled && value.trim() && items.length === 0 && empty && (
        <div className="absolute z-30 left-0 right-0 mt-1 rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-elevated)] shadow-lg px-3 py-2 text-[13px] text-[color:var(--text-muted)]">
          {empty}
        </div>
      )}
    </div>
  );
}

/** A country's regions matching the text, searched on the server (a country can have hundreds). */
export function useRegionSearch(token: string | null | undefined, country: string | null | undefined, text: string): CoreRegion[] {
  const [rows, setRows] = useState<CoreRegion[]>([]);
  const code = String(country ?? '').toUpperCase();
  useEffect(() => {
    if (!token || !/^[A-Z]{2}$/.test(code)) return;
    let live = true;
    const t = setTimeout(() => {
      void coreApi.listRegions(token, code, text.trim(), 50).then((r) => live && setRows(r.success && Array.isArray(r.data) ? r.data : []));
    }, 200);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [token, code, text]);
  return /^[A-Z]{2}$/.test(code) ? rows : [];
}

/**
 * The state or region of one country. Suggests that country's regions and still takes typed text, for a country
 * with no list. `onPick(null)` is never called: typing clears the code through `onChange`.
 */
export function RegionAutocomplete({
  token,
  country,
  value,
  disabled,
  inputClass,
  placeholder = 'Type to search states and regions…',
  onChange,
  onPick,
}: {
  token: string | null | undefined;
  /** Two-letter code of the chosen country. */
  country: string | null | undefined;
  value: string;
  disabled?: boolean;
  inputClass: string;
  placeholder?: string;
  onChange: (text: string) => void;
  onPick: (region: CoreRegion) => void;
}) {
  const regions = useRegionSearch(token, country, value);
  return (
    <Suggest
      value={value}
      items={regions}
      keyOf={(r) => r.code}
      label={(r) => (
        <>
          {r.name} <span className="text-[color:var(--text-muted)]">{r.code}{r.type && r.type !== 'region' ? ` · ${r.type}` : ''}</span>
        </>
      )}
      disabled={disabled}
      inputClass={inputClass}
      placeholder={country ? placeholder : 'Choose the country first, or type'}
      onChange={onChange}
      onPick={onPick}
    />
  );
}

function Chips({ chips, onRemove }: { chips: Array<{ key: string; label: string; unmatched?: boolean }>; onRemove: (key: string) => void }) {
  if (!chips.length) return null;
  return (
    <div className="flex flex-wrap gap-1.5">
      {chips.map((c) => (
        <span
          key={c.key}
          title={c.unmatched ? 'Not a known code: matched as text' : c.key}
          className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs ${c.unmatched ? 'border-amber-500/40 text-amber-600 dark:text-amber-400' : 'border-[color:var(--border-subtle)] text-[color:var(--text-primary)]'}`}
        >
          {c.label}
          <button type="button" aria-label={`Remove ${c.label}`} className="text-[color:var(--text-muted)] hover:text-red-400" onClick={() => onRemove(c.key)}>
            <FiX />
          </button>
        </span>
      ))}
    </div>
  );
}

/**
 * Several countries, saved as two-letter codes (territories and lead assignment rules). Older text values that are
 * not a known country stay in the list, marked, until someone removes them.
 */
export function CountryMultiSelect({
  token,
  value,
  onChange,
  inputClass,
  placeholder = 'Any country. Type to add one…',
}: {
  token: string | null | undefined;
  value: string[];
  onChange: (next: string[]) => void;
  inputClass: string;
  placeholder?: string;
}) {
  const countries = useCountries(token);
  const [text, setText] = useState('');
  const chosen = useMemo(() => new Set(value.map((v) => findCountry(countries, v)?.iso2 ?? v)), [value, countries]);
  const items = useMemo(() => searchCountries(countries, text).filter((c) => !chosen.has(c.iso2)), [countries, text, chosen]);
  const chips = value.map((v) => {
    const c = findCountry(countries, v);
    return { key: v, label: c ? c.name : v, unmatched: countries.length > 0 && !c };
  });
  const add = (code: string) => {
    if (!chosen.has(code)) onChange([...value, code]);
    setText('');
  };
  return (
    <div className="space-y-1.5">
      <Chips chips={chips} onRemove={(k) => onChange(value.filter((v) => v !== k))} />
      <Suggest
        value={text}
        items={items}
        keyOf={(c) => c.iso2}
        label={(c) => (
          <>
            {c.name} <span className="text-[color:var(--text-muted)]">{c.iso2}</span>
          </>
        )}
        inputClass={inputClass}
        placeholder={placeholder}
        onChange={setText}
        onPick={(c) => add(c.iso2)}
        onEnterText={(t) => add(findCountry(countries, t)?.iso2 ?? t)}
        empty="No matching country. Press Enter to add it as text."
      />
    </div>
  );
}

/**
 * Several states or regions (territories), saved as ISO 3166-2 codes. Suggestions come from the chosen countries;
 * typed text that is not a known region is kept as text.
 */
export function RegionMultiSelect({
  token,
  countries,
  value,
  onChange,
  inputClass,
}: {
  token: string | null | undefined;
  /** Codes or names of the territory's countries; regions are suggested from the first one picked. */
  countries: string[];
  value: string[];
  onChange: (next: string[]) => void;
  inputClass: string;
}) {
  const all = useCountries(token);
  const codes = useMemo(() => countries.map((v) => findCountry(all, v)?.iso2).filter(Boolean) as string[], [countries, all]);
  const [country, setCountry] = useState('');
  const active = codes.includes(country) ? country : codes[0] ?? '';
  const [text, setText] = useState('');
  const regions = useRegionSearch(token, active, text);
  const [names, setNames] = useState<Record<string, string>>({});
  // Names of saved codes, so an existing territory shows "Kerala (IN-KL)" and not only the code.
  useEffect(() => {
    if (!token) return;
    let live = true;
    for (const v of value) {
      const m = /^([A-Z]{2})-([A-Z0-9]{1,3})$/.exec(v);
      if (!m || names[v]) continue;
      void coreApi.listRegions(token, m[1], m[2], 5).then((r) => {
        const hit = r.success && Array.isArray(r.data) ? r.data.find((x) => x.code === v) : undefined;
        if (live && hit) setNames((n) => ({ ...n, [v]: hit.name }));
      });
    }
    return () => {
      live = false;
    };
  }, [token, value, names]);
  const items = regions.filter((r) => !value.includes(r.code));
  const add = (v: string, name?: string) => {
    if (name) setNames((n) => ({ ...n, [v]: name }));
    if (!value.includes(v)) onChange([...value, v]);
    setText('');
  };
  const chips = value.map((v) => ({ key: v, label: names[v] ? `${names[v]} (${v})` : v, unmatched: false }));
  return (
    <div className="space-y-1.5">
      <Chips chips={chips} onRemove={(k) => onChange(value.filter((v) => v !== k))} />
      <div className="flex gap-1.5">
        {codes.length > 1 && (
          <select className={`${inputClass} w-24 shrink-0`} value={active} onChange={(e) => setCountry(e.target.value)} aria-label="Country of the region">
            {codes.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        )}
        <div className="min-w-0 flex-1">
          <Suggest
            value={text}
            items={items}
            keyOf={(r) => r.code}
            label={(r) => (
              <>
                {r.name} <span className="text-[color:var(--text-muted)]">{r.code}</span>
              </>
            )}
            inputClass={inputClass}
            placeholder={active ? 'Any region. Type to add one…' : 'Choose a country to see its regions, or type'}
            onChange={setText}
            onPick={(r) => add(r.code, r.name)}
            onEnterText={(t) => add(t)}
          />
        </div>
      </div>
    </div>
  );
}
