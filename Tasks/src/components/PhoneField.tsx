/**
 * Phone field (AUT-261): the country's calling code beside the number, and a gentle note under it. The record keeps
 * what people type; the server saves the international form (+919876543210) beside it. Nothing is ever refused here:
 * a number that can't be read, an extension or a short internal number still saves, with a warning.
 */
import { useEffect, useState } from 'react';
import { coreApi, type CallingCode, type PhoneReading } from '../lib/api';

let codesCache: Promise<CallingCode[]> | null = null;
let codesToken = '';

function useCallingCodes(token: string | null | undefined): CallingCode[] {
  const [rows, setRows] = useState<CallingCode[]>([]);
  useEffect(() => {
    if (!token) return;
    if (!codesCache || codesToken !== token) {
      codesToken = token;
      codesCache = coreApi.phoneCodes(token).then((r) => (r.success && Array.isArray(r.data) ? r.data : []));
    }
    let live = true;
    void codesCache.then((list) => live && setRows(list));
    return () => {
      live = false;
    };
  }, [token]);
  return rows;
}

export default function PhoneField({
  token,
  value,
  onChange,
  country,
  inputClass,
  placeholder,
}: {
  token: string | null | undefined;
  value: string;
  onChange: (value: string) => void;
  /** The record's country (two-letter code); empty means the company's. */
  country?: string;
  inputClass: string;
  placeholder?: string;
}) {
  const codes = useCallingCodes(token);
  const [reading, setReading] = useState<PhoneReading | null>(null);
  const [picked, setPicked] = useState('');

  useEffect(() => {
    if (!token || !value.trim()) return;
    let live = true;
    const t = setTimeout(() => {
      void coreApi.checkPhone(token, value, picked || country || undefined).then((r) => live && setReading(r.success && r.data ? r.data : null));
    }, 400);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [token, value, country, picked]);

  // A cleared box shows no note from the number it held before.
  const note = value.trim() ? reading : null;
  const shown = picked || note?.country || country || note?.defaultCountry || '';
  const code = codes.find((c) => c.iso2 === shown);

  /** Choosing a country writes its code in front of the number, so what is saved says which country it is. */
  function pickCountry(iso2: string) {
    setPicked(iso2);
    const next = codes.find((c) => c.iso2 === iso2);
    if (!next) return;
    const text = value.trim();
    if (!text) return onChange(`+${next.callingCode} `);
    if (text.startsWith('+') && reading?.callingCode && text.replace(/[^\d+]/g, '').startsWith(`+${reading.callingCode}`)) {
      const digits = reading.callingCode.split('').join('[^\\d]*');
      return onChange(text.replace(new RegExp(`^\\+\\s*${digits}`), `+${next.callingCode}`));
    }
    if (!text.startsWith('+')) onChange(`+${next.callingCode} ${text}`);
  }

  return (
    <div className="space-y-1">
      <div className="flex gap-1.5">
        <select
          aria-label="Country calling code"
          className={`${inputClass} !w-24 shrink-0 px-1`}
          value={code?.iso2 ?? ''}
          onChange={(e) => pickCountry(e.target.value)}
        >
          <option value="">{code ? `+${code.callingCode}` : 'Code'}</option>
          {codes.map((c) => (
            <option key={c.iso2} value={c.iso2}>
              {c.name} +{c.callingCode}
            </option>
          ))}
        </select>
        <input className={inputClass} value={value} inputMode="tel" placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />
      </div>
      {note?.warning ? (
        <p className="text-[11px] text-amber-600 dark:text-amber-400">{note.warning}</p>
      ) : note?.e164 ? (
        <p className="text-[11px] text-[color:var(--text-muted)]">
          Saved as {note.e164}
          {note.extension ? `, extension ${note.extension}` : ''}
        </p>
      ) : null}
    </div>
  );
}
