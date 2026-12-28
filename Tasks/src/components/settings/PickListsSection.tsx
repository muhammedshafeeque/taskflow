import { useCallback, useEffect, useState } from 'react';
import { FiArrowDown, FiArrowUp, FiPlus } from 'react-icons/fi';
import { useAuth } from '../../contexts/useAuth';
import { coreApi } from '../../lib/api';
import { setPickList, type PickList, type PickOption, type PickProperty, type PickValue } from '../../lib/pickLists';

type Row = { key?: string; label: string; active: boolean; system?: boolean; custom?: boolean; props?: Record<string, PickValue> };

const inputCls =
  'w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-1.5 text-sm outline-none focus:border-[color:var(--accent)]';
const btn = 'rounded-lg border border-[color:var(--border-subtle)] px-3 py-1.5 text-xs hover:bg-[color:var(--bg-page)] disabled:opacity-50';
const btnMain = 'rounded-lg bg-[color:var(--accent)] px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50';
const toRows = (o: PickOption[]): Row[] => o.map(({ key, label, active, system, custom, props }) => ({ key, label, active, system, custom, ...(props ? { props } : {}) }));
const errorText = (r: { message?: string }, fallback: string) => r.message || fallback;

/**
 * AUT-245: the workspace's own pick lists, such as lead sources. An option can be renamed, moved, switched off or
 * merged into another. Options the app relies on can be renamed but not switched off. Records keep switched-off
 * values; a merge moves them to the other option. `prefixes` picks which lists show here (by key, like "crm.").
 */
export default function PickListsSection({ prefixes, title = 'Pick lists', onError }: { prefixes: string[]; title?: string; onError: (m: string) => void }) {
  const { token } = useAuth();
  const [lists, setLists] = useState<PickList[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!token) return;
    const r = await coreApi.listPickLists(token);
    if (!r.success || !Array.isArray(r.data)) return onError(errorText(r, 'Could not load the pick lists.'));
    setLists(r.data.filter((l) => prefixes.some((p) => l.key.startsWith(p))));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, prefixes.join('|')]);
  useEffect(() => {
    load();
  }, [load]);

  if (!lists?.length) return null;
  return (
    <section className="space-y-3">
      <div>
        <h2 className="font-semibold">{title}</h2>
        <p className="text-xs text-[color:var(--text-muted)]">
          The choices people pick from. Switching an option off hides it from new records; records that use it keep it. Merge moves every record to another option.
        </p>
      </div>
      {lists.map((l) => (
        <div key={l.key} className="rounded-xl border border-[color:var(--border-subtle)]">
          <button type="button" className="flex w-full items-center justify-between px-4 py-2.5 text-left" onClick={() => setOpen(open === l.key ? null : l.key)}>
            <span className="text-sm font-medium">{l.label}</span>
            <span className="text-xs text-[color:var(--text-muted)]">
              {l.options.filter((o) => o.active).length} active{l.options.some((o) => !o.active) ? ` · ${l.options.filter((o) => !o.active).length} off` : ''}
            </span>
          </button>
          {open === l.key && (
            <PickListEditor
              list={l}
              onSaved={(options) => {
                setPickList(l.key, options);
                setLists((all) => all?.map((x) => (x.key === l.key ? { ...x, options } : x)) ?? null);
              }}
              onError={onError}
            />
          )}
        </div>
      ))}
    </section>
  );
}

function PickListEditor({ list, onSaved, onError }: { list: PickList; onSaved: (o: PickOption[]) => void; onError: (m: string) => void }) {
  const { token } = useAuth();
  const [rows, setRows] = useState<Row[]>(() => toRows(list.options));
  const [busy, setBusy] = useState(false);
  const [merge, setMerge] = useState<{ from: string; into: string } | null>(null);
  const [note, setNote] = useState('');
  const can = list.canChange;
  const dirty = JSON.stringify(rows) !== JSON.stringify(toRows(list.options));

  const set = (i: number, patch: Partial<Row>) => setRows(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const move = (i: number, d: number) => {
    const next = [...rows];
    [next[i], next[i + d]] = [next[i + d], next[i]];
    setRows(next);
  };
  const save = async () => {
    if (!token) return;
    setBusy(true);
    setNote('');
    const r = await coreApi.savePickList(list.key, rows.map(({ key, label, active, props }) => ({ ...(key ? { key } : {}), label: label.trim(), active, ...(props ? { props } : {}) })), token);
    setBusy(false);
    if (!r.success || !Array.isArray(r.data)) return onError(errorText(r, `Could not save ${list.label}.`));
    setRows(toRows(r.data));
    onSaved(r.data);
    setNote('Saved.');
  };
  const runMerge = async () => {
    if (!token || !merge) return;
    setBusy(true);
    setNote('');
    const r = await coreApi.mergePickOption(list.key, merge.from, merge.into, token);
    setBusy(false);
    if (!r.success || !Array.isArray(r.data)) return onError(errorText(r, 'Could not merge the options.'));
    setMerge(null);
    setRows(toRows(r.data));
    onSaved(r.data);
    setNote('Merged.');
  };
  const saved = rows.filter((r) => r.key);

  return (
    <div className="space-y-2 border-t border-[color:var(--border-subtle)] px-4 py-3">
      {list.description && <p className="text-xs text-[color:var(--text-muted)]">{list.description}</p>}
      {(list.properties ?? []).some((p) => p.help) && (
        <ul className="text-xs text-[color:var(--text-muted)]">
          {(list.properties ?? []).filter((p) => p.help).map((p) => <li key={p.key}><span className="font-medium">{p.label}:</span> {p.help}</li>)}
        </ul>
      )}
      {rows.map((r, i) => (
        <div key={r.key ?? `new-${i}`} className="flex items-center gap-2">
          <input className={inputCls} value={r.label} maxLength={60} disabled={!can} onChange={(e) => set(i, { label: e.target.value })} aria-label="Option name" />
          <label className="flex shrink-0 items-center gap-1.5 text-xs" title={r.system ? 'The app relies on this option, so it stays on' : undefined}>
            <input type="checkbox" checked={r.active} disabled={!can || r.system} onChange={(e) => set(i, { active: e.target.checked })} /> On
          </label>
          <button type="button" disabled={!can || i === 0} onClick={() => move(i, -1)} className="p-1 disabled:opacity-30" aria-label="Move up"><FiArrowUp /></button>
          <button type="button" disabled={!can || i === rows.length - 1} onClick={() => move(i, 1)} className="p-1 disabled:opacity-30" aria-label="Move down"><FiArrowDown /></button>
          {!r.key && (
            <button type="button" className="p-1 text-xs text-red-400" onClick={() => setRows(rows.filter((_, j) => j !== i))}>Remove</button>
          )}
          {(list.properties ?? []).map((p) => (
            <PropInput key={p.key} prop={p} value={r.props?.[p.key]} disabled={!can} onChange={(v) => set(i, { props: { ...(r.props ?? {}), [p.key]: v } })} />
          ))}
        </div>
      ))}
      {can && (
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <button type="button" className={btn} onClick={() => setRows([...rows, { label: '', active: true }])}><FiPlus className="inline" /> Add option</button>
          <button type="button" className={btnMain} disabled={busy || !dirty || rows.some((r) => !r.label.trim())} onClick={save}>Save</button>
          {dirty && <button type="button" className={btn} onClick={() => setRows(toRows(list.options))}>Undo changes</button>}
          {!dirty && saved.length > 1 && !merge && (
            <button type="button" className={btn} onClick={() => setMerge({ from: '', into: '' })}>Merge options…</button>
          )}
          {note && <span className="text-xs text-[color:var(--text-muted)]">{note}</span>}
        </div>
      )}
      {merge && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg bg-[color:var(--bg-page)] p-2 text-xs">
          <span>Move every record from</span>
          <select className={`${inputCls} !w-auto`} value={merge.from} onChange={(e) => setMerge({ ...merge, from: e.target.value })} aria-label="Merge from">
            <option value="">Choose…</option>
            {saved.filter((r) => !r.system).map((r) => <option key={r.key} value={r.key}>{r.label}</option>)}
          </select>
          <span>to</span>
          <select className={`${inputCls} !w-auto`} value={merge.into} onChange={(e) => setMerge({ ...merge, into: e.target.value })} aria-label="Merge into">
            <option value="">Choose…</option>
            {saved.filter((r) => r.active && r.key !== merge.from).map((r) => <option key={r.key} value={r.key}>{r.label}</option>)}
          </select>
          <button type="button" className={btnMain} disabled={busy || !merge.from || !merge.into} onClick={runMerge}>Merge</button>
          <button type="button" className={btn} onClick={() => setMerge(null)}>Cancel</button>
        </div>
      )}
    </div>
  );
}

/** One property of an option (AUT-246): a tick, a choice or a short text, as the list defines it. */
function PropInput({ prop, value, disabled, onChange }: { prop: PickProperty; value: PickValue | undefined; disabled: boolean; onChange: (v: PickValue) => void }) {
  if (prop.type === 'flag') {
    return (
      <label className="flex shrink-0 items-center gap-1.5 text-xs" title={prop.help}>
        <input type="checkbox" checked={value === true} disabled={disabled} onChange={(e) => onChange(e.target.checked)} /> {prop.label}
      </label>
    );
  }
  if (prop.type === 'choice') {
    return (
      <select className={`${inputCls} !w-auto shrink-0`} value={String(value ?? '')} disabled={disabled} onChange={(e) => onChange(e.target.value)} aria-label={prop.label} title={prop.label}>
        {prop.choices.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
      </select>
    );
  }
  return <input className={`${inputCls} !w-40 shrink-0`} value={String(value ?? '')} maxLength={80} disabled={disabled} placeholder={prop.label} onChange={(e) => onChange(e.target.value)} aria-label={prop.label} title={prop.help ?? prop.label} />;
}
