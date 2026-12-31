import { useEffect, useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { api, crmApi, type CrmAccount } from '../../lib/api';
import { canAny } from '../../utils/moduleAccess';
import { GhostButton, PrimaryButton, SectionPage, Select, StatusPill, TextInput } from '../../components/moduleKit';

/** AUT-168: opening balances on a go-live date, and journals that repeat on a schedule. */

const BASE = '/accounts/books';
const num = (n: unknown) => (Number(n) || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const round2 = (n: number) => Math.round(n * 100) / 100;
const panel = 'rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-3';

type ChartAccount = { _id: string; code: string; name: string; type: string; active?: boolean };
type EditLine = { accountId: string; debit: string; credit: string };
type Party = { crmAccountId: string; amount: string; reference?: string; dueDate?: string };

function useChart() {
  const { token } = useAuth();
  const [chart, setChart] = useState<ChartAccount[]>([]);
  useEffect(() => {
    if (!token) return;
    api.get<ChartAccount[]>(`${BASE}/chart`, token).then((r) => r.success && setChart(r.data ?? []));
  }, [token]);
  return chart;
}

function LinesEditor({ lines, setLines, chart, disabled }: { lines: EditLine[]; setLines: (l: EditLine[]) => void; chart: ChartAccount[]; disabled?: boolean }) {
  const set = (i: number, patch: Partial<EditLine>) => setLines(lines.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const debit = round2(lines.reduce((s, l) => s + (Number(l.debit) || 0), 0));
  const credit = round2(lines.reduce((s, l) => s + (Number(l.credit) || 0), 0));
  return (
    <div className="space-y-2">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-[11px] uppercase text-[color:var(--text-muted)]">
            <th className="py-1.5">Account</th>
            <th className="text-right w-36">Debit</th>
            <th className="text-right w-36">Credit</th>
            <th className="w-10" />
          </tr>
        </thead>
        <tbody>
          {lines.map((l, i) => (
            <tr key={i}>
              <td className="py-1 pr-2">
                <Select aria-label={`Account on line ${i + 1}`} value={l.accountId} disabled={disabled} onChange={(e) => set(i, { accountId: e.target.value })}>
                  <option value="">Pick an account</option>
                  {chart.map((a) => (
                    <option key={a._id} value={a._id}>
                      {a.code} · {a.name}
                    </option>
                  ))}
                </Select>
              </td>
              <td className="px-1">
                <TextInput aria-label={`Debit on line ${i + 1}`} inputMode="decimal" className="text-right" value={l.debit} disabled={disabled} onChange={(e) => set(i, { debit: e.target.value, credit: e.target.value ? '' : l.credit })} />
              </td>
              <td className="px-1">
                <TextInput aria-label={`Credit on line ${i + 1}`} inputMode="decimal" className="text-right" value={l.credit} disabled={disabled} onChange={(e) => set(i, { credit: e.target.value, debit: e.target.value ? '' : l.debit })} />
              </td>
              <td>
                {!disabled && lines.length > 2 && (
                  <button type="button" aria-label={`Remove line ${i + 1}`} className="text-[color:var(--text-muted)] hover:text-rose-500" onClick={() => setLines(lines.filter((_, j) => j !== i))}>
                    ×
                  </button>
                )}
              </td>
            </tr>
          ))}
          <tr className="font-semibold">
            <td className="py-1.5">Total</td>
            <td className="text-right tabular-nums">{num(debit)}</td>
            <td className="text-right tabular-nums">{num(credit)}</td>
            <td />
          </tr>
        </tbody>
      </table>
      <div className="flex items-center gap-2">
        {!disabled && <GhostButton onClick={() => setLines([...lines, { accountId: '', debit: '', credit: '' }])}>Add line</GhostButton>}
        <StatusPill label={debit === credit && debit > 0 ? 'balanced' : `off by ${num(Math.abs(debit - credit))}`} tone={debit === credit && debit > 0 ? 'green' : 'amber'} />
      </div>
    </div>
  );
}

function PartyList({ title, rows, setRows, parties, disabled }: { title: string; rows: Party[]; setRows: (p: Party[]) => void; parties: CrmAccount[]; disabled?: boolean }) {
  const set = (i: number, patch: Partial<Party>) => setRows(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <div className="space-y-2">
      <h3 className="text-sm font-semibold">{title}</h3>
      <p className="text-xs text-gray-500 dark:text-gray-400">Each one becomes an open opening balance item, numbered OB-, that shows in ageing and statements and can be paid. It posts nothing more to the books.</p>
      {rows.map((r, i) => (
        <div key={i} className="flex gap-2">
          <Select aria-label={`${title} ${i + 1}`} value={r.crmAccountId} disabled={disabled} onChange={(e) => set(i, { crmAccountId: e.target.value })}>
            <option value="">Pick an account</option>
            {parties.map((p) => (
              <option key={p._id} value={p._id}>
                {p.name}
              </option>
            ))}
          </Select>
          <TextInput aria-label={`${title} ${i + 1} amount`} inputMode="decimal" className="w-36 text-right" value={r.amount} disabled={disabled} onChange={(e) => set(i, { amount: e.target.value })} />
          <TextInput aria-label={`${title} ${i + 1} reference`} placeholder="Their invoice numbers" className="w-48" value={r.reference ?? ''} disabled={disabled} onChange={(e) => set(i, { reference: e.target.value })} />
          <TextInput type="date" aria-label={`${title} ${i + 1} due date`} title="Due date (the go-live date when empty)" className="w-40" value={r.dueDate ?? ''} disabled={disabled} onChange={(e) => set(i, { dueDate: e.target.value })} />
        </div>
      ))}
      {!disabled && <GhostButton onClick={() => setRows([...rows, { crmAccountId: '', amount: '' }])}>Add</GhostButton>}
    </div>
  );
}

type OpeningData = {
  date: string | null;
  entry: { number: string; lines: Array<{ accountId: { _id: string } | string; debit: number; credit: number }> } | null;
  customers: Array<{ crmAccountId: string; amount: number; reference?: string; dueDate?: string }>;
  vendors: Array<{ crmAccountId: string; amount: number; reference?: string; dueDate?: string }>;
};

export function OpeningBalances() {
  const { token, user } = useAuth();
  const canEdit = canAny(user, 'taskflow.accounts.chart.manage');
  const chart = useChart();
  const [parties, setParties] = useState<CrmAccount[]>([]);
  const [date, setDate] = useState('');
  const [number, setNumber] = useState('');
  const [lines, setLines] = useState<EditLine[]>([
    { accountId: '', debit: '', credit: '' },
    { accountId: '', debit: '', credit: '' },
  ]);
  const [customers, setCustomers] = useState<Party[]>([]);
  const [vendors, setVendors] = useState<Party[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!token) return;
    crmApi.listAccounts(token, { limit: 500 }).then((r) => r.success && setParties(r.data?.data ?? []));
    api.get<OpeningData>(`${BASE}/opening-balances`, token).then((r) => {
      if (!r.success || !r.data) return;
      const d = r.data;
      if (d.date) setDate(d.date);
      if (d.entry) {
        setNumber(d.entry.number);
        setLines(d.entry.lines.map((l) => ({ accountId: typeof l.accountId === 'string' ? l.accountId : l.accountId._id, debit: l.debit ? String(l.debit) : '', credit: l.credit ? String(l.credit) : '' })));
      }
      setCustomers(d.customers.map((p) => ({ crmAccountId: String(p.crmAccountId), amount: String(p.amount), reference: p.reference, dueDate: p.dueDate ? String(p.dueDate).slice(0, 10) : '' })));
      setVendors(d.vendors.map((p) => ({ crmAccountId: String(p.crmAccountId), amount: String(p.amount), reference: p.reference, dueDate: p.dueDate ? String(p.dueDate).slice(0, 10) : '' })));
    });
  }, [token]);

  async function importFile(file: File) {
    if (!token) return;
    setErrors([]);
    setMessage('');
    const r = await api.post<{ lines: Array<{ accountId: string; debit: number; credit: number }>; errors: string[]; balanced: boolean }>(`${BASE}/opening-balances/import`, { csv: await file.text() }, token);
    if (!r.success || !r.data) return setErrors([r.message ?? 'Could not read the file']);
    setLines(r.data.lines.map((l) => ({ accountId: l.accountId, debit: l.debit ? String(l.debit) : '', credit: l.credit ? String(l.credit) : '' })));
    setErrors(r.data.errors);
    setMessage(`Read ${r.data.lines.length} accounts${r.data.balanced ? '' : '. Debits and credits are not equal yet'}. Check them, then save.`);
  }

  async function save() {
    if (!token) return;
    setBusy(true);
    setErrors([]);
    setMessage('');
    const party = (p: Party[]) => p.filter((x) => x.crmAccountId && x.amount).map((x) => ({ crmAccountId: x.crmAccountId, amount: Number(x.amount), reference: x.reference, dueDate: x.dueDate || undefined }));
    const r = await api.put<OpeningData>(
      `${BASE}/opening-balances`,
      { date, lines: lines.filter((l) => l.accountId).map((l) => ({ accountId: l.accountId, debit: Number(l.debit) || 0, credit: Number(l.credit) || 0 })), customers: party(customers), vendors: party(vendors) },
      token
    );
    setBusy(false);
    if (!r.success || !r.data) return setErrors([r.message ?? 'Could not save']);
    setNumber(r.data.entry?.number ?? '');
    setMessage(`Posted as ${r.data.entry?.number ?? 'the opening entry'}.`);
  }

  return (
    <SectionPage title="Opening balances" subtitle="Each account's balance on the day you start using these books. Posted as one entry, which only changes here.">
      <div className={panel}>
        <div className="flex flex-wrap items-end gap-3">
          <label className="text-sm">
            <span className="block font-medium">Go-live date</span>
            <TextInput type="date" aria-label="Go-live date" value={date} disabled={!canEdit} onChange={(e) => setDate(e.target.value)} className="w-44" />
          </label>
          {number && <StatusPill label={`posted as ${number}`} tone="green" />}
          {canEdit && (
            <label className="ml-auto text-sm cursor-pointer rounded-lg border border-[color:var(--border-subtle)] px-3 py-2">
              Import CSV
              <input
                type="file"
                accept=".csv,text/csv"
                aria-label="Import CSV"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void importFile(f);
                  e.target.value = '';
                }}
              />
            </label>
          )}
        </div>
        <p className="text-[12px] text-[color:var(--text-muted)]">CSV columns: account code, debit, credit. Or account code and balance, with credits as negative amounts.</p>
        <LinesEditor lines={lines} setLines={setLines} chart={chart.filter((a) => a.active !== false)} disabled={!canEdit} />
      </div>
      <div className={`${panel} grid gap-4 lg:grid-cols-2`}>
        <PartyList title="Customers who owe you" rows={customers} setRows={setCustomers} parties={parties} disabled={!canEdit} />
        <PartyList title="Vendors you owe" rows={vendors} setRows={setVendors} parties={parties} disabled={!canEdit} />
        <p className="text-[12px] text-[color:var(--text-muted)] lg:col-span-2">Optional. When listed, they must add up to the opening receivable and payable above.</p>
      </div>
      {errors.map((e) => (
        <p key={e} className="text-sm text-rose-500">
          {e}
        </p>
      ))}
      {message && <p className="text-sm text-emerald-600">{message}</p>}
      {canEdit && (
        <PrimaryButton onClick={save} disabled={busy || !date}>
          {number ? 'Replace opening balances' : 'Post opening balances'}
        </PrimaryButton>
      )}
    </SectionPage>
  );
}

type Recurring = {
  _id: string;
  name: string;
  memo: string;
  frequency: 'monthly' | 'quarterly';
  startDate: string;
  endDate?: string | null;
  nextRunDate?: string | null;
  mode: 'posted' | 'draft';
  reverseNextMonth: boolean;
  active: boolean;
  lines: Array<{ accountId: { _id: string; code: string; name: string } | string; debit: number; credit: number }>;
  pending: Array<{ date: string }>;
  runs: Array<{ date: string; status: 'posted' | 'failed' | 'voided'; number?: string; reversalNumber?: string; error?: string }>;
};

const emptyForm = () => ({ name: '', memo: '', frequency: 'monthly', startDate: '', endDate: '', mode: 'posted', reverseNextMonth: false, lines: [{ accountId: '', debit: '', credit: '' }, { accountId: '', debit: '', credit: '' }] as EditLine[] });
const dayOf = (s?: string | null) => (s ? s.slice(0, 10) : '');

export function RecurringJournals() {
  const { token, user } = useAuth();
  const canEdit = canAny(user, 'taskflow.accounts.journal.manage');
  const chart = useChart();
  const [rows, setRows] = useState<Recurring[]>([]);
  const [tick, setTick] = useState(0);
  const [form, setForm] = useState<ReturnType<typeof emptyForm> | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!token) return;
    api.get<Recurring[]>(`${BASE}/recurring-journals`, token).then((r) => (r.success ? setRows(r.data ?? []) : setError(r.message ?? 'Could not load')));
  }, [token, tick]);

  async function call(p: Promise<{ success: boolean; message?: string }>) {
    setError('');
    const r = await p;
    if (!r.success) {
      setError(r.message ?? 'Something went wrong');
      return false;
    }
    setTick((t) => t + 1);
    return true;
  }

  async function save() {
    if (!token || !form) return;
    const body = { ...form, endDate: form.endDate || null, lines: form.lines.filter((l) => l.accountId).map((l) => ({ accountId: l.accountId, debit: Number(l.debit) || 0, credit: Number(l.credit) || 0 })) };
    const ok = await call(editing ? api.patch(`${BASE}/recurring-journals/${editing}`, body, token) : api.post(`${BASE}/recurring-journals`, body, token));
    if (ok) {
      setForm(null);
      setEditing(null);
    }
  }

  function edit(r: Recurring) {
    setEditing(r._id);
    setForm({
      name: r.name,
      memo: r.memo,
      frequency: r.frequency,
      startDate: dayOf(r.startDate),
      endDate: dayOf(r.endDate),
      mode: r.mode,
      reverseNextMonth: r.reverseNextMonth,
      lines: r.lines.map((l) => ({ accountId: typeof l.accountId === 'string' ? l.accountId : l.accountId._id, debit: l.debit ? String(l.debit) : '', credit: l.credit ? String(l.credit) : '' })),
    });
  }

  return (
    <SectionPage
      title="Repeating journals"
      subtitle="Rent, depreciation, prepaid expenses and accruals, posted on a schedule. Checked every hour."
      toolbar={canEdit && !form ? <PrimaryButton onClick={() => (setEditing(null), setForm(emptyForm()))}>New repeating journal</PrimaryButton> : null}
    >
      {error && <p className="text-sm text-rose-500">{error}</p>}
      {form && (
        <div className={panel}>
          <div className="grid gap-3 sm:grid-cols-2">
            <TextInput aria-label="Name" placeholder="Name, such as Office rent" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            <TextInput aria-label="Memo" placeholder="Memo on each entry" value={form.memo} onChange={(e) => setForm({ ...form, memo: e.target.value })} />
            <label className="text-sm">
              <span className="block">First entry</span>
              <TextInput type="date" aria-label="First entry" value={form.startDate} onChange={(e) => setForm({ ...form, startDate: e.target.value })} />
            </label>
            <label className="text-sm">
              <span className="block">Last entry on or before (optional)</span>
              <TextInput type="date" aria-label="End date" value={form.endDate} onChange={(e) => setForm({ ...form, endDate: e.target.value })} />
            </label>
            <Select aria-label="How often" value={form.frequency} onChange={(e) => setForm({ ...form, frequency: e.target.value })}>
              <option value="monthly">Every month</option>
              <option value="quarterly">Every quarter</option>
            </Select>
            <Select aria-label="When due" value={form.mode} onChange={(e) => setForm({ ...form, mode: e.target.value })}>
              <option value="posted">Post it</option>
              <option value="draft">Wait as a draft for someone to post</option>
            </Select>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={form.reverseNextMonth} onChange={(e) => setForm({ ...form, reverseNextMonth: e.target.checked })} />
            It is an accrual: reverse it on the first day of the next month
          </label>
          <LinesEditor lines={form.lines} setLines={(lines) => setForm({ ...form, lines })} chart={chart.filter((a) => a.active !== false)} />
          <div className="flex gap-2">
            <PrimaryButton onClick={save}>{editing ? 'Save changes' : 'Create'}</PrimaryButton>
            <GhostButton onClick={() => (setForm(null), setEditing(null))}>Cancel</GhostButton>
          </div>
        </div>
      )}
      {!rows.length && !form && <p className="text-sm text-[color:var(--text-muted)]">No repeating journals yet.</p>}
      {rows.map((r) => (
        <div key={r._id} className={panel}>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold mr-auto">{r.name}</h2>
            <StatusPill label={r.active ? `next ${dayOf(r.nextRunDate) || 'none'}` : 'stopped'} tone={r.active ? 'green' : 'slate'} />
            <span className="text-[12px] text-[color:var(--text-muted)]">
              {r.frequency === 'quarterly' ? 'Every quarter' : 'Every month'}
              {r.mode === 'draft' ? ', as drafts' : ''}
              {r.reverseNextMonth ? ', reversed next month' : ''}
            </span>
            {canEdit && (
              <>
                <GhostButton onClick={() => edit(r)}>Edit</GhostButton>
                <GhostButton onClick={() => token && call(api.patch(`${BASE}/recurring-journals/${r._id}`, { active: !r.active }, token))}>{r.active ? 'Stop' : 'Start again'}</GhostButton>
              </>
            )}
          </div>
          {r.pending.map((p) => (
            <div key={p.date} className="flex items-center gap-2 text-sm">
              <StatusPill label="waiting" tone="amber" />
              <span>Entry for {dayOf(p.date)}</span>
              {canEdit && <PrimaryButton onClick={() => token && call(api.post(`${BASE}/recurring-journals/${r._id}/pending/${dayOf(p.date)}/post`, {}, token))}>Post</PrimaryButton>}
            </div>
          ))}
          {r.runs.length > 0 && (
            <ul className="text-sm space-y-1">
              {[...r.runs].reverse().slice(0, 6).map((x) => (
                <li key={`${x.date}-${x.status}`} className="flex items-center gap-2">
                  <span className="w-24 tabular-nums">{dayOf(x.date)}</span>
                  <StatusPill label={x.status} tone={x.status === 'posted' ? 'green' : x.status === 'failed' ? 'red' : 'slate'} />
                  <span className="text-[color:var(--text-muted)]">
                    {x.number ?? x.error ?? ''}
                    {x.reversalNumber ? `, reversed by ${x.reversalNumber}` : ''}
                  </span>
                  {canEdit && x.status === 'posted' && (
                    <GhostButton
                      onClick={() => {
                        const reason = window.prompt('Why are you voiding this entry?');
                        if (reason && token) void call(api.post(`${BASE}/recurring-journals/${r._id}/runs/${dayOf(x.date)}/void`, { reason }, token));
                      }}
                    >
                      Void
                    </GhostButton>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      ))}
    </SectionPage>
  );
}
