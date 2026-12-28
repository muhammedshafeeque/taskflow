import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { depreciationApi, type AssetClassRow, type DepreciationRunRow, type FixedAssetRegister, type UncapitalisedAsset } from '../../lib/api';
import { Field, GhostButton, Modal, PrimaryButton, SectionPage, Select, StatusPill, TextInput } from '../../components/moduleKit';
import { formatDateDDMMYYYY } from '../../lib/dateFormat';
import { formatNumber } from '../../lib/regional';
import { assetCategories } from '../../lib/modulePickLists';

/** Fixed-asset accounting (AUT-212): asset classes, capitalising assets, monthly depreciation runs and the register. */

type Tab = 'runs' | 'register' | 'capitalise' | 'classes';
type Account = { _id: string; code: string; name: string; type: string };
const TONE: Record<string, 'green' | 'amber' | 'blue' | 'slate'> = { draft: 'slate', approved: 'blue', posting: 'amber', posted: 'green' };
const n2 = (v: number) => formatNumber(v, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const nameOf = (v: unknown) => (v && typeof v === 'object' && 'name' in (v as object) ? (v as { name: string }).name : '');
const thisMonth = () => new Date().toISOString().slice(0, 7);

function ClassForm({ initial, accounts, onClose, onSaved }: { initial: Partial<AssetClassRow>; accounts: Account[]; onClose: () => void; onSaved: () => void }) {
  const { token } = useAuth();
  const [d, setD] = useState<Partial<AssetClassRow>>({ method: 'straight_line', usefulLifeMonths: 36, salvagePercent: 0, categories: [], ...initial });
  const [error, setError] = useState('');
  const pick = (field: keyof AssetClassRow, label: string, types: string[]) => (
    <Field label={label}>
      <Select value={String(d[field] ?? '')} onChange={(e) => setD({ ...d, [field]: e.target.value })}>
        <option value="">Choose an account</option>
        {accounts.filter((a) => types.includes(a.type)).map((a) => <option key={a._id} value={a._id}>{a.code} {a.name}</option>)}
      </Select>
    </Field>
  );
  const save = async () => {
    if (!token) return;
    const r = await depreciationApi.saveClass(d, token);
    if (r.success) onSaved();
    else setError(r.message ?? 'Could not save');
  };
  return (
    <Modal wide title={d._id ? `Edit ${d.name}` : 'New asset class'} onClose={onClose} footer={<><GhostButton onClick={onClose}>Cancel</GhostButton><PrimaryButton onClick={() => void save()}>Save</PrimaryButton></>}>
      <Field label="Name"><TextInput value={d.name ?? ''} onChange={(e) => setD({ ...d, name: e.target.value })} placeholder="Laptops" /></Field>
      <div className="grid grid-cols-2 gap-2">
        <Field label="Method">
          <Select value={d.method} onChange={(e) => setD({ ...d, method: e.target.value as AssetClassRow['method'] })}>
            <option value="straight_line">Straight-line</option>
            <option value="declining_balance">Declining balance</option>
          </Select>
        </Field>
        <Field label="Useful life (months)"><TextInput type="number" min={1} value={d.usefulLifeMonths ?? ''} onChange={(e) => setD({ ...d, usefulLifeMonths: Number(e.target.value) })} /></Field>
        <Field label="Salvage (% of cost)"><TextInput type="number" min={0} max={99} value={d.salvagePercent ?? 0} onChange={(e) => setD({ ...d, salvagePercent: Number(e.target.value) })} /></Field>
        {d.method === 'declining_balance' && (
          <Field label="Rate a year (%, empty for double straight-line)"><TextInput type="number" min={0} value={d.decliningRatePercent ?? ''} onChange={(e) => setD({ ...d, decliningRatePercent: e.target.value === '' ? null : Number(e.target.value) })} /></Field>
        )}
      </div>
      <Field label="Default class for these categories">
        <div className="flex flex-wrap gap-3 text-sm">
          {assetCategories(d.categories).map(({ id: c, label }) => (
            <label key={c} className="flex items-center gap-1">
              <input type="checkbox" checked={(d.categories ?? []).includes(c)} onChange={(e) => setD({ ...d, categories: e.target.checked ? [...(d.categories ?? []), c] : (d.categories ?? []).filter((x) => x !== c) })} />
              {label}
            </label>
          ))}
        </div>
      </Field>
      <div className="grid grid-cols-2 gap-2">
        {pick('assetAccountId', 'Asset (cost) account', ['asset'])}
        {pick('accumulatedAccountId', 'Accumulated depreciation account', ['asset'])}
        {pick('expenseAccountId', 'Depreciation expense account', ['expense'])}
        {pick('gainLossAccountId', 'Gain or loss on disposal', ['income', 'expense'])}
      </div>
      <p className="text-xs text-[color:var(--text-muted)]">Devices received on a purchase order are capitalised in the class that is the default for their category. Book the vendor bill line for them to the asset account so the register matches the ledger.</p>
      {error && <p className="text-sm text-red-400">{error}</p>}
    </Modal>
  );
}

function ClassesTab() {
  const { token } = useAuth();
  const [rows, setRows] = useState<AssetClassRow[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [editing, setEditing] = useState<Partial<AssetClassRow> | null>(null);
  const load = useCallback(() => {
    if (!token) return;
    void depreciationApi.classes(token).then((r) => r.success && setRows(r.data ?? []));
    void depreciationApi.chart(token).then((r) => r.success && setAccounts(r.data ?? []));
  }, [token]);
  useEffect(load, [load]);
  const acc = (id?: string) => {
    const a = accounts.find((x) => x._id === id);
    return a ? `${a.code} ${a.name}` : '—';
  };
  return (
    <div className="space-y-2">
      <PrimaryButton onClick={() => setEditing({})}>New class</PrimaryButton>
      <table className="w-full text-sm">
        <thead className="text-left text-xs text-[color:var(--text-muted)]"><tr><th className="py-1">Class</th><th>Method</th><th>Life</th><th>Salvage</th><th>For</th><th>Accounts</th><th>Assets</th><th /></tr></thead>
        <tbody>
          {rows.map((c) => (
            <tr key={c._id} className="border-t border-[color:var(--border-subtle)] align-top">
              <td className="py-1.5">{c.name}{!c.active && <StatusPill label="off" tone="slate" />}</td>
              <td>{c.method === 'straight_line' ? 'Straight-line' : `Declining${c.decliningRatePercent ? ` ${c.decliningRatePercent}%` : ''}`}</td>
              <td>{c.usefulLifeMonths} months</td>
              <td>{c.salvagePercent}%</td>
              <td>{c.categories.join(', ') || '—'}</td>
              <td className="text-xs">{acc(c.assetAccountId)} · {acc(c.accumulatedAccountId)} · {acc(c.expenseAccountId)} · {acc(c.gainLossAccountId)}</td>
              <td>{c.assetCount ?? 0}</td>
              <td className="text-right"><GhostButton onClick={() => setEditing(c)}>Edit</GhostButton></td>
            </tr>
          ))}
        </tbody>
      </table>
      {editing && <ClassForm initial={editing} accounts={accounts} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(); }} />}
    </div>
  );
}

function CapitaliseTab() {
  const { token } = useAuth();
  const [rows, setRows] = useState<UncapitalisedAsset[]>([]);
  const [classes, setClasses] = useState<AssetClassRow[]>([]);
  const [choice, setChoice] = useState<Record<string, { classId: string; on: string; cost: string }>>({});
  const [msg, setMsg] = useState('');
  const load = useCallback(() => {
    if (!token) return;
    void depreciationApi.uncapitalised(token).then((r) => r.success && setRows(r.data ?? []));
    void depreciationApi.classes(token).then((r) => r.success && setClasses((r.data ?? []).filter((c) => c.active)));
  }, [token]);
  useEffect(load, [load]);
  const valueOf = (a: UncapitalisedAsset) => choice[a._id] ?? { classId: a.suggestedClass?._id ?? '', on: (a.purchaseDate ?? '').slice(0, 10), cost: String(a.purchaseCost ?? '') };
  const go = async (a: UncapitalisedAsset) => {
    if (!token) return;
    const v = valueOf(a);
    const r = await depreciationApi.capitalise(a._id, { classId: v.classId, capitalisedOn: v.on || undefined, cost: v.cost ? Number(v.cost) : undefined }, token);
    setMsg(r.success ? `${a.assetTag} capitalised` : r.message ?? 'Could not capitalise');
    if (r.success) load();
  };
  return (
    <div className="space-y-2">
      <p className="text-xs text-[color:var(--text-muted)]">Assets with no class yet. Devices received on purchase orders are capitalised by themselves when their category has a default class.</p>
      {msg && <p className="text-xs">{msg}</p>}
      <table className="w-full text-sm">
        <thead className="text-left text-xs text-[color:var(--text-muted)]"><tr><th className="py-1">Asset</th><th>Category</th><th>Class</th><th>Capitalised on</th><th>Cost</th><th /></tr></thead>
        <tbody>
          {rows.map((a) => {
            const v = valueOf(a);
            const set = (k: keyof typeof v, val: string) => setChoice({ ...choice, [a._id]: { ...v, [k]: val } });
            return (
              <tr key={a._id} className="border-t border-[color:var(--border-subtle)]">
                <td className="py-1.5">{a.name} ({a.assetTag})</td>
                <td>{a.category}</td>
                <td><Select value={v.classId} onChange={(e) => set('classId', e.target.value)}><option value="">Choose</option>{classes.map((c) => <option key={c._id} value={c._id}>{c.name}</option>)}</Select></td>
                <td><TextInput type="date" value={v.on} onChange={(e) => set('on', e.target.value)} /></td>
                <td><TextInput type="number" min={0} value={v.cost} onChange={(e) => set('cost', e.target.value)} /> <span className="text-xs">{a.currency}</span></td>
                <td className="text-right"><GhostButton disabled={!v.classId} onClick={() => void go(a)}>Capitalise</GhostButton></td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {rows.length === 0 && <p className="text-sm text-[color:var(--text-muted)]">Every asset with a cost is capitalised.</p>}
    </div>
  );
}

function RunsTab() {
  const { token, user } = useAuth();
  const [rows, setRows] = useState<DepreciationRunRow[]>([]);
  const [open, setOpen] = useState<DepreciationRunRow | null>(null);
  const [period, setPeriod] = useState(thisMonth());
  const [error, setError] = useState('');
  const load = useCallback(() => {
    if (token) void depreciationApi.runs(token).then((r) => r.success && setRows(r.data ?? []));
  }, [token]);
  useEffect(load, [load]);
  const act = async (fn: () => Promise<{ success: boolean; data?: unknown; message?: string }>) => {
    setError('');
    const r = await fn();
    if (!r.success) setError(r.message ?? 'Could not do that');
    else if (r.data && typeof r.data === 'object' && 'period' in (r.data as object)) setOpen(r.data as DepreciationRunRow);
    else setOpen(null);
    load();
  };
  const createdBy = open && typeof open.createdBy === 'object' ? open.createdBy._id : String(open?.createdBy ?? '');
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-2">
        <Field label="Month"><TextInput type="month" value={period} onChange={(e) => setPeriod(e.target.value)} /></Field>
        <PrimaryButton onClick={() => token && void act(() => depreciationApi.createRun(period, token))}>Work out the run</PrimaryButton>
      </div>
      {error && <p className="text-sm text-red-400">{error}</p>}
      <table className="w-full text-sm">
        <thead className="text-left text-xs text-[color:var(--text-muted)]"><tr><th className="py-1">Month</th><th>Status</th><th>Depreciation</th><th>Journals</th><th>Approved by</th></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r._id} className="border-t border-[color:var(--border-subtle)]">
              <td className="py-1.5"><button type="button" className="text-[color:var(--accent)] hover:underline" onClick={() => token && void depreciationApi.run(r._id, token).then((x) => x.success && x.data && setOpen(x.data))}>{r.period}</button></td>
              <td><StatusPill label={r.status} tone={TONE[r.status]} /></td>
              <td>{r.totals.map((t) => `${t.className} ${n2(t.amount)} ${t.currency}`).join(' · ') || 'Nothing to charge'}</td>
              <td>{r.totals.map((t) => t.journalNumber).filter(Boolean).join(', ') || '—'}</td>
              <td>{nameOf(r.approvedBy) || '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {open && token && (
        <Modal
          wide
          title={`Depreciation for ${open.period}`}
          onClose={() => setOpen(null)}
          footer={
            <>
              {(open.status === 'draft' || open.status === 'approved') && <GhostButton onClick={() => void act(() => depreciationApi.refreshRun(open._id, token))}>Work out again</GhostButton>}
              {(open.status === 'draft' || open.status === 'approved') && <GhostButton onClick={() => window.confirm('Delete this run?') && void act(() => depreciationApi.deleteRun(open._id, token))}>Delete</GhostButton>}
              {open.status === 'draft' && createdBy !== user?.id && <PrimaryButton onClick={() => void act(() => depreciationApi.approveRun(open._id, token))}>Approve</PrimaryButton>}
              {(open.status === 'approved' || open.status === 'posting') && <PrimaryButton onClick={() => window.confirm('Post these journals? A posted run is locked.') && void act(() => depreciationApi.postRun(open._id, token))}>Post to the ledger</PrimaryButton>}
            </>
          }
        >
          <p className="text-xs text-[color:var(--text-muted)]">
            <StatusPill label={open.status} tone={TONE[open.status]} /> Worked out by {nameOf(open.createdBy) || '—'}
            {open.approvedBy ? `, approved by ${nameOf(open.approvedBy)}` : ''}{open.postedAt ? `, posted on ${formatDateDDMMYYYY(open.postedAt)}` : ''}.
            {open.status === 'draft' && createdBy === user?.id ? ' Someone else approves it.' : ''}
          </p>
          <table className="w-full text-xs">
            <thead className="text-left text-[color:var(--text-muted)]"><tr><th className="py-1">Asset</th><th>Months</th><th className="text-right">Depreciation</th><th className="text-right">Book value after</th></tr></thead>
            <tbody>
              {(open.lines ?? []).map((l) => (
                <tr key={l.assetId} className="border-t border-[color:var(--border-subtle)]">
                  <td className="py-1">{l.name} ({l.assetTag})</td>
                  <td>{l.months}</td>
                  <td className="text-right">{n2(l.amount)} {l.currency}</td>
                  <td className="text-right">{n2(l.bookValueAfter)} {l.currency}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="text-sm">{open.totals.map((t) => <div key={`${t.classId}${t.currency}`}>{t.className}: {n2(t.amount)} {t.currency}{t.journalNumber ? ` (${t.journalNumber})` : ''}</div>)}</div>
        </Modal>
      )}
    </div>
  );
}

function RegisterTab() {
  const { token } = useAuth();
  const [q, setQ] = useState({ from: `${new Date().getFullYear()}-01`, to: thisMonth(), groupBy: 'class' });
  const [data, setData] = useState<FixedAssetRegister | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (token) void depreciationApi.register(q, token).then((r) => (r.success ? (setData(r.data ?? null), setError('')) : setError(r.message ?? 'Could not load')));
  }, [token, q]);
  const cols: Array<[keyof FixedAssetRegister['rows'][number], string]> = [
    ['openingCost', 'Cost at start'], ['additions', 'Additions'], ['disposals', 'Disposals'], ['closingCost', 'Cost at end'],
    ['openingDepreciation', 'Depreciation at start'], ['depreciation', 'In period'], ['disposedDepreciation', 'On disposals'], ['closingDepreciation', 'Depreciation at end'], ['bookValue', 'Book value'],
  ];
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-2">
        <Field label="From"><TextInput type="month" value={q.from} onChange={(e) => setQ({ ...q, from: e.target.value })} /></Field>
        <Field label="To"><TextInput type="month" value={q.to} onChange={(e) => setQ({ ...q, to: e.target.value })} /></Field>
        <Field label="By">
          <Select value={q.groupBy} onChange={(e) => setQ({ ...q, groupBy: e.target.value })}>
            <option value="class">Class</option>
            <option value="location">Location</option>
            <option value="department">Department</option>
          </Select>
        </Field>
      </div>
      {error && <p className="text-sm text-red-400">{error}</p>}
      {data && (
        <>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="text-left text-[color:var(--text-muted)]"><tr><th className="py-1">{q.groupBy}</th><th>Currency</th>{cols.map(([, l]) => <th key={l} className="text-right">{l}</th>)}</tr></thead>
              <tbody>
                {data.rows.map((r) => (
                  <tr key={`${r.group}${r.currency}`} className="border-t border-[color:var(--border-subtle)]">
                    <td className="py-1">{r.group}</td>
                    <td>{r.currency}</td>
                    {cols.map(([k]) => <td key={k} className="text-right">{n2(Number(r[k]))}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {data.rows.length === 0 && <p className="text-sm text-[color:var(--text-muted)]">No capitalised assets in this period.</p>}
          {data.ledgerCheck.length > 0 && (
            <div>
              <h3 className="text-xs font-semibold mb-1">Against the ledger at the end of {data.to} ({data.baseCurrency})</h3>
              <table className="text-xs">
                <thead className="text-left text-[color:var(--text-muted)]"><tr><th className="py-1 pr-4">Account</th><th className="pr-4">For</th><th className="text-right pr-4">Ledger</th><th className="text-right pr-4">Register</th><th className="text-right">Difference</th></tr></thead>
                <tbody>
                  {data.ledgerCheck.map((c) => (
                    <tr key={c.account + c.kind}>
                      <td className="py-0.5 pr-4">{c.account}</td>
                      <td className="pr-4">{c.kind}</td>
                      <td className="text-right pr-4">{n2(c.ledger)}</td>
                      <td className="text-right pr-4">{n2(c.register)}</td>
                      <td className={`text-right ${c.difference ? 'text-amber-500' : 'text-green-500'}`}>{n2(c.difference)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="text-xs text-[color:var(--text-muted)] mt-1">A difference on the cost account usually means a purchase was booked to another account, or an asset was capitalised without one.</p>
            </div>
          )}
        </>
      )}
    </div>
  );
}

export default function Depreciation() {
  const [tab, setTab] = useState<Tab>('runs');
  return (
    <SectionPage title="Depreciation" subtitle="Asset classes, capitalised assets, monthly depreciation posted to the ledger, and the fixed-asset register.">
      <div className="flex flex-wrap gap-2 text-xs">
        {([['runs', 'Monthly runs'], ['register', 'Register'], ['capitalise', 'Capitalise'], ['classes', 'Classes']] as const).map(([k, l]) => (
          <button key={k} type="button" onClick={() => setTab(k)} className={`rounded-full px-3 py-1 ${tab === k ? 'bg-[color:var(--accent)] text-white' : 'border border-[color:var(--border-subtle)]'}`}>{l}</button>
        ))}
      </div>
      {tab === 'runs' && <RunsTab />}
      {tab === 'register' && <RegisterTab />}
      {tab === 'capitalise' && <CapitaliseTab />}
      {tab === 'classes' && <ClassesTab />}
    </SectionPage>
  );
}
