import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { coreApi, type PublicHolidayPlaces, type PublicHolidayRow, type PublicHolidayType } from '../../lib/api';

const card = 'rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)]';
const btn = 'h-8 rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 text-[12px] font-medium hover:bg-[color:var(--bg-elevated)] disabled:opacity-50';
const btnMain = 'btn-primary h-8 rounded-md px-3 text-[12px] font-medium disabled:opacity-50';
const field = 'h-8 rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-2 text-[12px]';
const TYPES: PublicHolidayType[] = ['public', 'bank', 'optional', 'observance'];
const ORIGIN: Record<PublicHolidayRow['origin'], string> = { rules: 'From the built-in rules', file: 'From a file', manual: 'Added by hand' };

type Draft = { date: string; name: string; type: PublicHolidayType };

/** One saved holiday, editable in place. */
const HolidayRow = memo(function HolidayRow({ row, onSave, onDelete }: { row: PublicHolidayRow; onSave: (id: string, d: Draft) => Promise<boolean>; onDelete: (row: PublicHolidayRow) => void }) {
  const [draft, setDraft] = useState<Draft | null>(null);
  if (!draft) {
    return (
      <tr className="border-t border-[color:var(--border-subtle)]">
        <td className="py-1.5 pr-3 font-mono text-[12px]">{row.date}</td>
        <td className="py-1.5 pr-3">{row.name}</td>
        <td className="py-1.5 pr-3 text-[color:var(--text-muted)]">{row.type}</td>
        <td className="py-1.5 pr-3 text-[11px] text-[color:var(--text-muted)]">{ORIGIN[row.origin]}</td>
        <td className="py-1.5 text-right whitespace-nowrap">
          <button type="button" className="text-[12px] text-[color:var(--accent)] mr-3" onClick={() => setDraft({ date: row.date, name: row.name, type: row.type })} aria-label={`Edit ${row.name}`}>
            Edit
          </button>
          <button type="button" className="text-[12px] text-rose-500" onClick={() => onDelete(row)} aria-label={`Delete ${row.name}`}>
            Delete
          </button>
        </td>
      </tr>
    );
  }
  return (
    <tr className="border-t border-[color:var(--border-subtle)]">
      <td className="py-1.5 pr-3">
        <input type="date" aria-label="Date" className={field} value={draft.date} onChange={(e) => setDraft({ ...draft, date: e.target.value })} />
      </td>
      <td className="py-1.5 pr-3">
        <input aria-label="Name" className={`${field} w-full`} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
      </td>
      <td className="py-1.5 pr-3">
        <select aria-label="Type" className={field} value={draft.type} onChange={(e) => setDraft({ ...draft, type: e.target.value as PublicHolidayType })}>
          {TYPES.map((t) => <option key={t}>{t}</option>)}
        </select>
      </td>
      <td />
      <td className="py-1.5 text-right whitespace-nowrap">
        <button type="button" className="text-[12px] text-[color:var(--accent)] mr-3" onClick={() => void onSave(row.id, draft).then((ok) => ok && setDraft(null))}>
          Save
        </button>
        <button type="button" className="text-[12px] text-[color:var(--text-muted)]" onClick={() => setDraft(null)}>
          Cancel
        </button>
      </td>
    </tr>
  );
});

/**
 * Core → Standard lists → Public holidays (AUT-417): the public holidays HR imports from, kept as data for the whole
 * server. A platform administrator adds, edits, deletes or uploads them, or starts a year from the built-in rules.
 */
export default function PublicHolidaysList({ token, isAdmin }: { token: string; isAdmin: boolean }) {
  const [places, setPlaces] = useState<PublicHolidayPlaces>({ saved: [], rules: [] });
  const [country, setCountry] = useState('');
  const [state, setState] = useState('');
  const [year, setYear] = useState(() => new Date().getFullYear());
  const [rows, setRows] = useState<PublicHolidayRow[]>([]);
  const [adding, setAdding] = useState<Draft>({ date: '', name: '', type: 'public' });
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState('');
  const [note, setNote] = useState('');

  const loadPlaces = useCallback(() => {
    coreApi.publicHolidayPlaces(token).then((r) => {
      if (!r.success || !r.data) return;
      setPlaces(r.data);
      setCountry((c) => c || r.data!.saved[0]?.code || r.data!.rules.find((p) => p.code === 'IN')?.code || r.data!.rules[0]?.code || '');
    });
  }, [token]);
  useEffect(loadPlaces, [loadPlaces]);

  // Every country either list knows, with the states of both.
  const countries = useMemo(() => {
    const byCode = new Map<string, { code: string; name: string; states: Map<string, string> }>();
    for (const p of [...places.saved, ...places.rules]) {
      const c = byCode.get(p.code) ?? { code: p.code, name: p.name, states: new Map<string, string>() };
      if (c.name === c.code) c.name = p.name;
      for (const s of p.states) if (!c.states.has(s.code) || c.states.get(s.code) === s.code) c.states.set(s.code, s.name);
      byCode.set(p.code, c);
    }
    return [...byCode.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [places]);
  const states = useMemo(() => [...(countries.find((c) => c.code === country)?.states ?? new Map<string, string>())].sort((a, b) => a[1].localeCompare(b[1])), [countries, country]);
  const hasRules = useMemo(() => places.rules.some((p) => p.code === country && (!state || p.states.some((s) => s.code === state))), [places.rules, country, state]);
  const saved = places.saved.find((p) => p.code === country);

  const loadRows = useCallback(() => {
    if (!isAdmin || !country) return;
    coreApi.listPublicHolidays(token, { country, state, year }).then((r) => setRows(r.success && Array.isArray(r.data) ? r.data : []));
  }, [token, isAdmin, country, state, year]);
  useEffect(loadRows, [loadRows]);

  const refresh = useCallback(() => {
    loadRows();
    loadPlaces();
  }, [loadRows, loadPlaces]);

  const save = useCallback(
    async (id: string, d: Draft) => {
      const r = await coreApi.updatePublicHoliday(token, id, d);
      if (!r.success) {
        setNote(r.message ?? 'Could not save the holiday');
        return false;
      }
      refresh();
      return true;
    },
    [token, refresh],
  );
  const remove = useCallback(
    async (row: PublicHolidayRow) => {
      if (!confirm(`Delete ${row.name} on ${row.date}? Workspaces that already imported it keep their copy.`)) return;
      const r = await coreApi.deletePublicHoliday(token, row.id);
      if (!r.success) setNote(r.message ?? 'Could not delete the holiday');
      refresh();
    },
    [token, refresh],
  );
  async function add() {
    setBusy('add');
    const r = await coreApi.addPublicHoliday(token, { country, state, ...adding });
    setBusy('');
    if (!r.success) return setNote(r.message ?? 'Could not add the holiday');
    setAdding({ date: '', name: '', type: 'public' });
    setNote('');
    refresh();
  }
  async function fill() {
    setBusy('fill');
    const r = await coreApi.fillPublicHolidaysFromRules(token, { country, state, year });
    setBusy('');
    setNote(r.success && r.data ? `${r.data.added} holidays copied from the built-in rules${r.data.kept ? `, ${r.data.kept} already saved and left as they are` : ''}. Check the dates before HR imports them.` : r.message ?? 'Could not copy the rules');
    refresh();
  }
  async function upload() {
    if (!file) return;
    setBusy('upload');
    const r = await coreApi.uploadPublicHolidays(token, file, country, state || undefined);
    setBusy('');
    if (!r.success || !r.data) return setNote(r.message ?? 'Could not read the file');
    setNote(
      r.data.errors.length
        ? `Nothing was saved. Fix these lines and upload again: ${r.data.errors.map((e) => `line ${e.line}: ${e.message}`).join('; ')}`
        : `${r.data.added} holidays added${r.data.updated ? `, ${r.data.updated} updated` : ''}.`,
    );
    refresh();
  }

  return (
    <section className={`${card} p-4 space-y-3`} aria-labelledby="public-holidays-heading">
      <div>
        <h2 id="public-holidays-heading" className="text-[13px] font-semibold text-[color:var(--text-primary)]">
          Public holidays
        </h2>
        <p className="text-[12px] text-[color:var(--text-muted)]">
          The holidays HR picks from in HR, Holidays, Import, by country, state and year. Holidays of the whole country show for every state. Dates change every year, so keep each year here and fix it when a date is announced.
        </p>
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-[12px]">
          <span className="block text-[color:var(--text-muted)]">Country</span>
          <select className={field} value={country} onChange={(e) => { setCountry(e.target.value); setState(''); }}>
            {countries.map((c) => <option key={c.code} value={c.code}>{c.name}</option>)}
          </select>
        </label>
        <label className="text-[12px]">
          <span className="block text-[color:var(--text-muted)]">State</span>
          <select className={field} value={state} onChange={(e) => setState(e.target.value)}>
            <option value="">Whole country</option>
            {states.map(([code, name]) => <option key={code} value={code}>{name}</option>)}
          </select>
        </label>
        <label className="text-[12px]">
          <span className="block text-[color:var(--text-muted)]">Year</span>
          <input type="number" className={`${field} w-24`} value={year} min={1900} max={2099} onChange={(e) => setYear(Number(e.target.value) || new Date().getFullYear())} />
        </label>
      </div>
      {saved?.years?.length ? (
        <p className="text-[12px] text-[color:var(--text-muted)]">Saved years for {saved.name}: {saved.years.join(', ')}.</p>
      ) : (
        <p className="text-[12px] text-[color:var(--text-muted)]">No holidays are saved for this country yet, so HR can only import them from a CSV file.</p>
      )}
      {!isAdmin ? (
        <p className="text-[11px] text-[color:var(--text-muted)]">Public holidays are shared by the whole server, so only a platform administrator can change them.</p>
      ) : (
        <>
          <table className="w-full text-[12px]">
            <thead>
              <tr className="text-left text-[11px] text-[color:var(--text-muted)]">
                <th className="pb-1 font-medium">Date</th>
                <th className="pb-1 font-medium">Name</th>
                <th className="pb-1 font-medium">Type</th>
                <th className="pb-1 font-medium">Came from</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => <HolidayRow key={r.id} row={r} onSave={save} onDelete={remove} />)}
              {rows.length === 0 && (
                <tr>
                  <td colSpan={5} className="py-2 text-[color:var(--text-muted)]">No holidays saved for {state ? 'this state' : 'the whole country'} in {year}.</td>
                </tr>
              )}
              <tr className="border-t border-[color:var(--border-subtle)]">
                <td className="py-1.5 pr-3"><input type="date" aria-label="New holiday date" className={field} value={adding.date} onChange={(e) => setAdding({ ...adding, date: e.target.value })} /></td>
                <td className="py-1.5 pr-3"><input aria-label="New holiday name" placeholder="Name" className={`${field} w-full`} value={adding.name} onChange={(e) => setAdding({ ...adding, name: e.target.value })} /></td>
                <td className="py-1.5 pr-3">
                  <select aria-label="New holiday type" className={field} value={adding.type} onChange={(e) => setAdding({ ...adding, type: e.target.value as PublicHolidayType })}>
                    {TYPES.map((t) => <option key={t}>{t}</option>)}
                  </select>
                </td>
                <td />
                <td className="py-1.5 text-right">
                  <button type="button" className={btnMain} disabled={!adding.date || !adding.name.trim() || busy === 'add'} onClick={() => void add()}>Add</button>
                </td>
              </tr>
            </tbody>
          </table>
          <div className="flex flex-wrap items-end gap-2">
            <label className="text-[12px]">
              <span className="block text-[color:var(--text-muted)]">Upload a list (.csv or .xlsx with date, name, and optional type and state columns)</span>
              <input type="file" accept=".csv,.xlsx" className="text-[12px]" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
            </label>
            <button type="button" className={btn} disabled={!file || busy === 'upload'} onClick={() => void upload()}>
              {busy === 'upload' ? 'Uploading…' : 'Upload'}
            </button>
            {hasRules && (
              <button type="button" className={btn} disabled={busy === 'fill'} onClick={() => void fill()}>
                {busy === 'fill' ? 'Copying…' : `Start ${year} from the built-in rules`}
              </button>
            )}
          </div>
        </>
      )}
      {note && <p role="status" className="text-[12px] text-[color:var(--text-muted)]">{note}</p>}
    </section>
  );
}
