import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { cmdbApi, discoveryApi, type CiType, type DiscoveryQueueItem, type ImportPreview } from '../../lib/api';
import { Field, GhostButton, PrimaryButton, Select, SectionPage, StatusPill, TextInput } from '../../components/moduleKit';
import { ModuleLoader } from '../../components/loaders/ModuleLoader';

/** Keeping the inventory current: CSV import, the discovery review queue, stale devices and discovery keys (AUT-210). */

const CATEGORIES = ['laptop', 'desktop', 'mobile', 'server', 'network', 'peripheral', 'other'];
const ago = (iso?: string) => (iso ? `${Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 86400000))} days ago` : '—');

function ImportTab() {
  const { token } = useAuth();
  const [target, setTarget] = useState<'asset' | 'ci'>('asset');
  const [types, setTypes] = useState<CiType[]>([]);
  const [typeKey, setTypeKey] = useState('');
  const [csv, setCsv] = useState('');
  const [fileName, setFileName] = useState('');
  const [updateIfExists, setUpdateIfExists] = useState(false);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [result, setResult] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => { if (token) cmdbApi.types(token).then((r) => { if (r.success && r.data) { setTypes(r.data); setTypeKey((k) => k || r.data![0]?.key || ''); } }); }, [token]);
  const body = (m: Record<string, string> = mapping) => ({ target, typeKey: target === 'ci' ? typeKey : undefined, csv, updateIfExists, mapping: m });

  const runPreview = async (m?: Record<string, string>) => {
    if (!token || !csv) return;
    setBusy(true);
    const r = await discoveryApi.preview(body(m), token);
    setBusy(false);
    if (!r.success || !r.data) { setError(r.message ?? 'Could not read the file'); setPreview(null); return; }
    setError(''); setResult(''); setPreview(r.data);
    // Keep explicit choices, including "skip this column", alongside the automatic ones.
    setMapping(Object.fromEntries(r.data.headers.map((h) => [h, (m ?? mapping)[h] ?? r.data!.mapping[h] ?? ''])));
  };
  const commit = async () => {
    if (!token || !preview) return;
    setBusy(true);
    const r = await discoveryApi.commit(body(), token);
    setBusy(false);
    if (!r.success || !r.data) { setError(r.message ?? 'The import failed'); return; }
    setResult(`Added ${r.data.created}, updated ${r.data.updated}${r.data.failed.length ? `, skipped ${r.data.failed.length}` : ''}.`);
    setPreview(null);
  };
  const onFile = async (f: File | undefined) => {
    if (!f) return;
    setFileName(f.name);
    setCsv(await f.text());
    setPreview(null);
  };

  return (
    <div className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-4 items-end">
        <Field label="Import">
          <Select value={target} onChange={(e) => { setTarget(e.target.value as 'asset' | 'ci'); setPreview(null); setMapping({}); }}>
            <option value="asset">Assets</option><option value="ci">Configuration items</option>
          </Select>
        </Field>
        {target === 'ci' && (
          <Field label="Item type">
            <Select value={typeKey} onChange={(e) => { setTypeKey(e.target.value); setPreview(null); setMapping({}); }}>
              {types.map((t) => <option key={t._id} value={t.key}>{t.name}</option>)}
            </Select>
          </Field>
        )}
        <Field label="CSV file"><input type="file" accept=".csv,text/csv" onChange={(e) => onFile(e.target.files?.[0])} className="text-sm" /></Field>
        <GhostButton onClick={() => token && discoveryApi.downloadTemplate(target, target === 'ci' ? typeKey : undefined, token)}>Download template</GhostButton>
      </div>
      <label className="flex items-center gap-2 text-[13px]"><input type="checkbox" checked={updateIfExists} onChange={(e) => { setUpdateIfExists(e.target.checked); setPreview(null); }} />Update records that already exist (matched by asset tag, serial or hostname; for items by key or hostname)</label>
      <div className="flex gap-2"><PrimaryButton onClick={() => runPreview()} disabled={!csv || busy}>Preview{fileName ? ` ${fileName}` : ''}</PrimaryButton></div>
      {error && <p className="text-sm text-rose-500">{error}</p>}
      {result && <p className="text-sm text-emerald-500">{result}</p>}
      {preview && (
        <>
          <div className="rounded-xl border border-[color:var(--border-subtle)] p-3 space-y-2">
            <p className="text-xs font-semibold uppercase tracking-wider text-[color:var(--text-muted)]">Columns</p>
            <div className="grid gap-2 sm:grid-cols-3">
              {preview.headers.map((h) => (
                <Field key={h} label={h}>
                  <Select value={mapping[h] ?? ''} onChange={(e) => { const m = { ...mapping, [h]: e.target.value }; setMapping(m); runPreview(m); }}>
                    <option value="">Skip this column</option>
                    {preview.fields.map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}
                  </Select>
                </Field>
              ))}
            </div>
          </div>
          <p className="text-sm">{preview.summary.rows} rows: {preview.summary.create} to add, {preview.summary.update} to update, {preview.summary.skip} with problems that will be skipped.</p>
          <div className="max-h-80 overflow-y-auto rounded-xl border border-[color:var(--border-subtle)]">
            <table className="w-full text-sm">
              <thead className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]"><tr><th className="text-left px-3 py-2">Row</th><th className="text-left px-3 py-2">Record</th><th className="text-left px-3 py-2">Will</th><th className="text-left px-3 py-2">Problems</th></tr></thead>
              <tbody>
                {preview.plans.map((p) => (
                  <tr key={p.row} className="border-t border-[color:var(--border-subtle)]">
                    <td className="px-3 py-1.5 tabular-nums">{p.row}</td>
                    <td className="px-3 py-1.5">{p.label}</td>
                    <td className="px-3 py-1.5"><StatusPill label={p.action === 'update' ? `update (${p.matchedOn})` : p.action} tone={p.action === 'skip' ? 'red' : p.action === 'update' ? 'blue' : 'green'} /></td>
                    <td className="px-3 py-1.5 text-rose-500 text-[12px]">{p.errors.join('; ')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <PrimaryButton onClick={commit} disabled={busy || preview.summary.create + preview.summary.update === 0}>Import {preview.summary.create + preview.summary.update} rows</PrimaryButton>
        </>
      )}
    </div>
  );
}

function QueueTab() {
  const { token } = useAuth();
  const [rows, setRows] = useState<DiscoveryQueueItem[] | null>(null);
  const [choice, setChoice] = useState<Record<string, { category: string; name: string; assetId: string }>>({});
  const [msg, setMsg] = useState('');
  const load = useCallback(() => { if (token) discoveryApi.queue(token).then((r) => r.success && r.data && setRows(r.data)); }, [token]);
  useEffect(load, [load]);
  const accept = async (item: DiscoveryQueueItem) => {
    if (!token) return;
    const c = choice[item._id] ?? { category: 'other', name: '', assetId: '' };
    const r = await discoveryApi.accept(item._id, c.assetId ? { assetId: c.assetId } : { category: c.category, name: c.name || undefined }, token);
    setMsg(r.success && r.data ? r.data.resolution : r.message ?? 'Could not accept it');
    load();
  };
  const dismiss = async (id: string) => { if (token && confirm('Dismiss this device? If it reports again, it comes back.')) { await discoveryApi.dismiss(id, token); load(); } };
  if (!rows) return <ModuleLoader size="block" label="Loading the review queue…" />;
  return (
    <div className="space-y-3">
      <p className="text-sm text-[color:var(--text-muted)]">Devices that reported but are not in the inventory, or that match more than one asset. Nothing is added until someone decides here.</p>
      {msg && <p className="text-sm text-emerald-500">{msg}</p>}
      {rows.length === 0 && <p className="text-sm text-[color:var(--text-muted)]">Nothing waiting.</p>}
      {rows.map((item) => {
        const c = choice[item._id] ?? { category: 'other', name: '', assetId: '' };
        const set = (patch: Partial<typeof c>) => setChoice({ ...choice, [item._id]: { ...c, ...patch } });
        return (
          <div key={item._id} className="rounded-xl border border-[color:var(--border-subtle)] p-3 space-y-2 text-sm">
            <div className="flex items-center justify-between gap-2">
              <p className="font-medium">{item.report.hostname || item.report.name || item.report.serial || 'Unknown device'}</p>
              <StatusPill label={item.kind === 'conflict' ? 'matches several assets' : 'not in inventory'} tone={item.kind === 'conflict' ? 'red' : 'amber'} />
            </div>
            <p className="text-[12px] text-[color:var(--text-muted)]">
              {[item.report.serial && `Serial ${item.report.serial}`, item.report.os, item.report.ips?.[0], item.report.macs?.[0], `${item.report.software?.length ?? 0} programs`, `seen ${item.seenCount} times, last ${ago(item.lastSeenAt)}`].filter(Boolean).join(' · ')}
            </p>
            {item.candidates.length > 0 && (
              <p className="text-[12px]">Matches: {item.candidates.map((x) => (typeof x.assetId === 'object' ? `${x.assetId.assetTag} ${x.assetId.name} (by ${x.matchedOn})` : '')).join('; ')}</p>
            )}
            <div className="grid gap-2 sm:grid-cols-[1fr_1fr_1fr_auto_auto] items-end">
              <Field label="Link to asset">
                <Select value={c.assetId} onChange={(e) => set({ assetId: e.target.value })}>
                  <option value="">Add as a new asset</option>
                  {item.candidates.map((x) => (typeof x.assetId === 'object' ? <option key={x.assetId._id} value={x.assetId._id}>{x.assetId.assetTag} · {x.assetId.name}</option> : null))}
                </Select>
              </Field>
              <Field label="Name"><TextInput disabled={!!c.assetId} value={c.name} placeholder={item.report.hostname ?? ''} onChange={(e) => set({ name: e.target.value })} /></Field>
              <Field label="Category">
                <Select disabled={!!c.assetId} value={c.category} onChange={(e) => set({ category: e.target.value })}>{CATEGORIES.map((x) => <option key={x} value={x}>{x}</option>)}</Select>
              </Field>
              <PrimaryButton onClick={() => accept(item)}>{c.assetId ? 'Link' : 'Add'}</PrimaryButton>
              <GhostButton onClick={() => dismiss(item._id)}>Dismiss</GhostButton>
            </div>
          </div>
        );
      })}
    </div>
  );
}

function StaleTab() {
  const { token } = useAuth();
  const [data, setData] = useState<Awaited<ReturnType<typeof discoveryApi.stale>>['data'] | null>(null);
  const [days, setDays] = useState(30);
  const load = useCallback(() => { if (token) discoveryApi.stale(token).then((r) => { if (r.success && r.data) { setData(r.data); setDays(r.data.staleDays); } }); }, [token]);
  useEffect(load, [load]);
  const save = async () => { if (token) { await discoveryApi.saveSettings(days, token); load(); } };
  if (!data) return <ModuleLoader size="block" label="Loading…" />;
  return (
    <div className="space-y-3">
      <div className="flex items-end gap-2">
        <Field label="A device is stale after this many days without a report"><TextInput type="number" min={1} max={365} value={days} onChange={(e) => setDays(Number(e.target.value))} /></Field>
        <GhostButton onClick={save}>Save</GhostButton>
      </div>
      {data.assets.length === 0 ? <p className="text-sm text-[color:var(--text-muted)]">No stale devices.</p> : (
        <ul className="divide-y divide-[color:var(--border-subtle)] text-sm">
          {data.assets.map((a) => (
            <li key={a._id} className="flex items-center justify-between py-2">
              <span><span className="font-medium">{a.assetTag} · {a.name}</span> <span className="text-[12px] text-[color:var(--text-muted)]">{a.category}{a.hostname ? ` · ${a.hostname}` : ''}{a.assignedUserId && typeof a.assignedUserId === 'object' ? ` · ${a.assignedUserId.name}` : ''}</span></span>
              <span className="text-[12px] text-amber-600">last seen {ago(a.discovered?.lastSeenAt)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function KeysTab() {
  const { token } = useAuth();
  const [keys, setKeys] = useState<Awaited<ReturnType<typeof discoveryApi.keys>>['data'] | null>(null);
  const [name, setName] = useState('');
  const [fresh, setFresh] = useState('');
  const load = useCallback(() => { if (token) discoveryApi.keys(token).then((r) => r.success && r.data && setKeys(r.data)); }, [token]);
  useEffect(load, [load]);
  const create = async () => {
    if (!token) return;
    const r = await discoveryApi.createKey(name || 'Discovery agent', token);
    if (r.success && r.data) { setFresh(r.data.key); setName(''); load(); }
  };
  const revoke = async (id: string) => { if (token && confirm('Revoke this key? Agents using it stop reporting.')) { await discoveryApi.revokeKey(id, token); load(); } };
  return (
    <div className="space-y-3 text-sm">
      <p className="text-[color:var(--text-muted)]">
        A discovery key lets an agent or another tool report devices to <code>POST /api/assets/discovery/report</code> with the <code>X-Discovery-Key</code> header.
        The agent script is in the repository under deploy/discovery-agent, and its README shows how to run it on a schedule.
      </p>
      <div className="flex items-end gap-2"><Field label="Name"><TextInput value={name} placeholder="Office laptops" onChange={(e) => setName(e.target.value)} /></Field><PrimaryButton onClick={create}>Make a key</PrimaryButton></div>
      {fresh && (
        <div className="rounded-xl border border-amber-400/50 bg-amber-500/5 p-3">
          <p className="font-medium">Copy this key now. It is not shown again.</p>
          <code className="break-all">{fresh}</code>
        </div>
      )}
      <ul className="divide-y divide-[color:var(--border-subtle)]">
        {(keys ?? []).map((k) => (
          <li key={k._id} className="flex items-center justify-between py-2">
            <span>{k.name} <span className="text-[12px] text-[color:var(--text-muted)]">{k.keyPrefix}… · {k.lastUsedAt ? `last used ${ago(k.lastUsedAt)}` : 'never used'}</span></span>
            {k.revokedAt ? <span className="text-[12px] text-[color:var(--text-muted)]">revoked</span> : <button type="button" className="text-xs text-rose-500 hover:underline" onClick={() => revoke(k._id)}>Revoke</button>}
          </li>
        ))}
      </ul>
    </div>
  );
}

export default function Discovery() {
  const [tab, setTab] = useState<'import' | 'queue' | 'stale' | 'keys'>('import');
  return (
    <SectionPage title="Discovery and import" subtitle="Bring assets and configuration items in from a CSV, let agents report devices, and review what doesn't match the inventory.">
      <div className="flex gap-2 text-xs mb-4">
        {([['import', 'CSV import'], ['queue', 'Review queue'], ['stale', 'Stale devices'], ['keys', 'Keys']] as const).map(([k, l]) => (
          <button key={k} type="button" onClick={() => setTab(k)} className={`rounded-full px-3 py-1 ${tab === k ? 'bg-[color:var(--accent)] text-white' : 'border border-[color:var(--border-subtle)]'}`}>{l}</button>
        ))}
      </div>
      {tab === 'import' && <ImportTab />}
      {tab === 'queue' && <QueueTab />}
      {tab === 'stale' && <StaleTab />}
      {tab === 'keys' && <KeysTab />}
    </SectionPage>
  );
}
