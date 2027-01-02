/**
 * Import holidays (AUT-262): pick a country, state, year and the company location they apply to, or a CSV file,
 * review the list and add only the ticked rows. Nothing is saved until HR presses Add.
 */
import { useEffect, useMemo, useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { api } from '../../lib/api';
import { fmtDate } from '../../components/crudFormat';
import { Field, GhostButton, Modal, PrimaryButton, Select, StatusPill, TextInput } from '../../components/moduleKit';

type Place = { code: string; name: string; leftOut: number; states: { code: string; name: string }[] };
type PreviewRow = {
  date: string;
  name: string;
  type?: 'public' | 'bank' | 'optional' | 'observance';
  optional?: boolean;
  location?: string;
  sourceKey?: string;
  toBeConfirmed?: boolean;
  substitute?: boolean;
  alreadyAdded: boolean;
  sameDay: string | null;
  usedBy: string[];
  suggested: boolean;
};

export default function HolidayImportModal({ year, onClose, onDone }: { year: number; onClose: () => void; onDone: () => void }) {
  const { token } = useAuth();
  const [mode, setMode] = useState<'list' | 'csv'>('list');
  const [places, setPlaces] = useState<Place[]>([]);
  const [country, setCountry] = useState('');
  const [state, setState] = useState('');
  const [importYear, setImportYear] = useState(year);
  const [location, setLocation] = useState('');
  const [csv, setCsv] = useState('');
  const [rows, setRows] = useState<PreviewRow[] | null>(null);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [errors, setErrors] = useState<{ line: number; message: string }[]>([]);
  const [leftOut, setLeftOut] = useState(0);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    if (!token) return;
    api.get<{ places: Place[]; defaults: { country: string | null; state: string | null } }>('/hrms/holiday-import/places', token).then((r) => {
      if (!r.success || !r.data) return;
      setPlaces(r.data.places);
      const c = r.data.places.find((p) => p.code === r.data!.defaults.country);
      if (c) {
        setCountry(c.code);
        if (c.states.some((s) => s.code === r.data!.defaults.state)) setState(r.data.defaults.state ?? '');
      }
    });
  }, [token]);

  const states = useMemo(() => places.find((p) => p.code === country)?.states ?? [], [places, country]);
  const showRows = (data: { rows: PreviewRow[]; errors?: { line: number; message: string }[]; leftOut?: number }) => {
    setRows(data.rows);
    setPicked(new Set(data.rows.map((r, i) => (r.suggested ? i : -1)).filter((i) => i >= 0)));
    setErrors(data.errors ?? []);
    setLeftOut(data.leftOut ?? 0);
  };

  const preview = async () => {
    if (!token) return;
    setBusy(true);
    setMessage('');
    const res =
      mode === 'list'
        ? await api.get<{ rows: PreviewRow[]; leftOut: number }>(`/hrms/holiday-import/preview?${new URLSearchParams({ country, state, year: String(importYear), location })}`, token)
        : await api.post<{ rows: PreviewRow[]; errors: { line: number; message: string }[] }>('/hrms/holiday-import/preview-csv', { csv, location }, token);
    setBusy(false);
    if (res.success && res.data) showRows(res.data);
    else setMessage(res.message ?? 'Could not read the holidays');
  };

  const add = async () => {
    if (!token || !rows) return;
    const chosen = rows.filter((_, i) => picked.has(i));
    const warn = chosen.filter((r) => r.usedBy.length);
    if (warn.length && !confirm(`${warn.length} of these days were already counted by leave or payroll. Add them anyway?`)) return;
    setBusy(true);
    const res = await api.post<{ added: number; skipped: number }>('/hrms/holiday-import', { rows: chosen, location, source: mode === 'csv' ? 'csv' : 'holidays' }, token);
    setBusy(false);
    if (!res.success || !res.data) return setMessage(res.message ?? 'Could not add the holidays');
    onDone();
    setRows(null);
    setMessage(`Added ${res.data.added}${res.data.skipped ? `, ${res.data.skipped} were already there` : ''}.`);
  };

  const toggle = (i: number) => setPicked((p) => {
    const next = new Set(p);
    if (next.has(i)) next.delete(i);
    else next.add(i);
    return next;
  });

  const readFile = (f: File | undefined) => f && f.text().then(setCsv);

  return (
    <Modal
      title="Import holidays"
      onClose={onClose}
      wide
      footer={
        <>
          <GhostButton onClick={onClose}>Close</GhostButton>
          {rows ? (
            <PrimaryButton disabled={busy || picked.size === 0} onClick={add}>
              {busy ? 'Adding…' : `Add ${picked.size} holiday${picked.size === 1 ? '' : 's'}`}
            </PrimaryButton>
          ) : (
            <PrimaryButton disabled={busy || (mode === 'list' ? !country : !csv.trim())} onClick={preview}>
              {busy ? 'Loading…' : 'Show holidays'}
            </PrimaryButton>
          )}
        </>
      }
    >
      {!rows && (
        <>
          <div className="flex gap-2 text-sm">
            <GhostButton className={mode === 'list' ? 'border-[color:var(--accent)]' : ''} onClick={() => setMode('list')}>Public holidays</GhostButton>
            <GhostButton className={mode === 'csv' ? 'border-[color:var(--accent)]' : ''} onClick={() => setMode('csv')}>CSV file</GhostButton>
          </div>
          {mode === 'list' && places.length === 0 && (
            <p className="text-xs text-[color:var(--text-muted)]">
              No public holidays are saved on this server yet. A platform administrator can add them on Core, Standard lists, Public holidays. Meanwhile you can import a CSV file.
            </p>
          )}
          {mode === 'list' ? (
            <div className="grid grid-cols-2 gap-3">
              <Field label="Country">
                <Select value={country} onChange={(e) => { setCountry(e.target.value); setState(''); }}>
                  <option value="">Choose…</option>
                  {places.map((p) => <option key={p.code} value={p.code}>{p.name}</option>)}
                </Select>
              </Field>
              <Field label="State or region">
                <Select value={state} onChange={(e) => setState(e.target.value)} disabled={!states.length}>
                  <option value="">Whole country</option>
                  {states.map((s) => <option key={s.code} value={s.code}>{s.name}</option>)}
                </Select>
              </Field>
              <Field label="Year">
                <Select value={String(importYear)} onChange={(e) => setImportYear(Number(e.target.value))}>
                  {[-1, 0, 1, 2].map((d) => <option key={d}>{year + d}</option>)}
                </Select>
              </Field>
              <Field label="Company location (blank = all)">
                <TextInput value={location} onChange={(e) => setLocation(e.target.value)} placeholder="e.g. Kochi office" />
              </Field>
            </div>
          ) : (
            <div className="space-y-3">
              <p className="text-xs text-[color:var(--text-muted)]">Columns: date (YYYY-MM-DD or DD/MM/YYYY), name, optional (yes/no), location, and “to be confirmed” for dates announced later. Use this for a government list or holidays that follow the moon.</p>
              <input type="file" accept=".csv,text/csv" onChange={(e) => readFile(e.target.files?.[0])} className="text-sm" />
              <Field label="Location for rows without one (blank = all)">
                <TextInput value={location} onChange={(e) => setLocation(e.target.value)} />
              </Field>
            </div>
          )}
        </>
      )}
      {message && <div className="rounded-lg border border-[color:var(--border-subtle)] px-3 py-2 text-sm">{message}</div>}
      {rows && (
        <>
          {leftOut > 0 && (
            <p className="text-xs text-[color:var(--text-muted)]">
              {leftOut} holidays of this country aren’t in the list, mostly ones that follow the moon (Eid, Diwali…), because their dates are announced each year. Add them by hand or from a CSV file.
            </p>
          )}
          {errors.length > 0 && (
            <ul className="text-xs text-rose-600 list-disc pl-5">{errors.map((e) => <li key={e.line}>Line {e.line}: {e.message}</li>)}</ul>
          )}
          {rows.length === 0 ? (
            <p className="text-sm text-[color:var(--text-muted)]">No holidays found.</p>
          ) : (
            <table className="w-full text-sm">
              <tbody>
                {rows.map((r, i) => (
                  <tr key={`${r.sourceKey ?? r.date}-${i}`} className="border-b border-[color:var(--border-subtle)] last:border-0 align-top">
                    <td className="py-1.5 pr-2">
                      <input type="checkbox" checked={picked.has(i)} disabled={r.alreadyAdded} onChange={() => toggle(i)} aria-label={`Add ${r.name}`} />
                    </td>
                    <td className="py-1.5 pr-2 whitespace-nowrap">{fmtDate(r.date)}</td>
                    <td className="py-1.5 pr-2">
                      {r.name}
                      {r.sameDay && <div className="text-xs text-amber-600">{r.sameDay} is already on this day</div>}
                      {r.usedBy.map((u) => <div key={u} className="text-xs text-amber-600">{u}</div>)}
                    </td>
                    <td className="py-1.5 pr-2 whitespace-nowrap space-x-1">
                      {r.type && <StatusPill label={r.type} tone={r.type === 'public' ? 'green' : 'slate'} />}
                      {r.toBeConfirmed && <StatusPill label="to be confirmed" tone="amber" />}
                      {r.alreadyAdded && <StatusPill label="already added" />}
                    </td>
                    {mode === 'csv' && <td className="py-1.5 text-xs text-[color:var(--text-muted)]">{r.location || 'All locations'}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <GhostButton onClick={() => setRows(null)}>Back</GhostButton>
        </>
      )}
    </Modal>
  );
}
