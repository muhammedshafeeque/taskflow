import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useAuth } from '../../contexts/useAuth';
import { api, billingApi, financeCaptureApi, type BankLineSuggestions, type BillRead } from '../../lib/api';
import { lowRing } from '../../lib/captureFields';
import { AiWhy } from '../../components/ai/AiSuggestion';
import { CaptureConfidence } from '../../components/ai/CaptureConfidence';
import { canAny } from '../../utils/moduleAccess';
import { CrudPage, type Row } from '../../components/CrudPage';
import { fmtDate } from '../../components/crudFormat';
import { Field, GhostButton, Modal, PrimaryButton, SectionPage, Select, StatusPill, TextArea, TextInput } from '../../components/moduleKit';
import { BudgetReport, CashFlowReport, CompareReport, ExportButtons, ProjectProfitReport } from './MoreReports';
import GstReturnsReport from './GstReturnsReport';
import { baseCurrency } from '../../lib/workspaceDefaults';

/** Double-entry books: settings, chart, journals, statements, payables, banking. */
const A = {
  chart: 'taskflow.accounts.chart.manage',
  journalManage: 'taskflow.accounts.journal.manage',
  billManage: 'taskflow.accounts.bill.manage',
  billApprove: 'taskflow.accounts.bill.approve',
  billPay: 'taskflow.accounts.bill.pay',
  creditManage: 'taskflow.accounts.credit_note.manage',
  bankManage: 'taskflow.accounts.bank.manage',
  periodClose: 'taskflow.accounts.period.close',
};

const POSTING_LABELS: Record<string, string> = {
  receivable: 'Accounts receivable',
  revenue: 'Sales / revenue',
  taxPayable: 'Output tax payable',
  inputTax: 'Input tax receivable',
  bank: 'Default bank / cash',
  payable: 'Accounts payable',
  expenseDefault: 'Default expense',
  employeeReimbursements: 'Employee reimbursements payable',
  salaryExpense: 'Salary expense',
  payrollDeductions: 'Payroll deductions payable',
  employerContributionExpense: 'Employer contributions expense',
  statutoryPayable: 'Statutory contributions payable',
  paymentFees: 'Bank and payment fees',
  taxWithheld: 'Tax withheld by customers (TDS)',
  retainedEarnings: 'Retained earnings (year-end close)',
  fxGainLoss: 'Exchange gains and losses',
  employeeAdvances: 'Employee advances and loans',
  interestIncome: 'Interest income (employee loans)',
};

const num = (n: unknown) => (Number(n) || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function useData<T>(path: string | null) {
  const { token } = useAuth();
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState('');
  const reload = useCallback(() => {
    if (!token || !path) return;
    api.get<T>(path, token).then((r) => (r.success ? (setData(r.data ?? null), setError('')) : setError(r.message ?? 'Failed')));
  }, [token, path]);
  useEffect(reload, [reload]);
  return { data, error, reload };
}

function Panel({ title, children, right }: { title?: string; children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-3">
      {(title || right) && (
        <div className="flex items-center justify-between gap-3">
          {title && <h2 className="text-sm font-semibold">{title}</h2>}
          {right}
        </div>
      )}
      {children}
    </div>
  );
}

function AccountSelect({ accounts, value, onChange, filter }: { accounts: Row[]; value: string; onChange: (v: string) => void; filter?: string[] }) {
  return (
    <Select value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">— not set —</option>
      {accounts
        .filter((a) => !filter || filter.includes(String(a.type)))
        .map((a) => (
          <option key={String(a._id)} value={String(a._id)}>
            {String(a.code)} · {String(a.name)}
          </option>
        ))}
    </Select>
  );
}

// ── Documents not in the books (AUT-164) ───────────────────────────────────
type Unposted = { total: number; reasons: Array<{ reason: string; count: number }>; rows: Array<{ _id: string; sourceType: string; label?: string; kind: 'skipped' | 'failed'; reason: string; attempts: number; firstAt?: string; lastAt?: string }> };

/** What should be in the books but is not, with why; post each again, or all once the mapping is fixed. */
export function UnpostedPanel({ canPost }: { canPost: boolean }) {
  const { token } = useAuth();
  const list = useData<Unposted>('/accounts/books/unposted');
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  if (!list.data || list.data.total === 0) return null;
  const run = async (id: string | null) => {
    if (!token) return;
    setBusy(id ?? 'all');
    const r = id ? await api.post<{ posted: boolean; reason: string | null; label: string | null }>(`/accounts/books/unposted/${id}/post`, {}, token) : await api.post<{ tried: number; posted: number }>('/accounts/books/unposted/post-all', {}, token);
    setBusy('');
    if (!r.success || !r.data) setMsg(r.message ?? 'Failed');
    else if (id) {
      const d = r.data as { posted: boolean; reason: string | null; label: string | null };
      setMsg(d.posted ? `${d.label ?? 'Document'} is posted.` : `${d.label ?? 'Document'} is still not posted: ${d.reason}`);
    } else {
      const d = r.data as { tried: number; posted: number };
      setMsg(`Posted ${d.posted} of ${d.tried}.${d.posted < d.tried ? ' The rest still show why.' : ''}`);
    }
    list.reload();
  };
  return (
    <Panel
      title={`${list.data.total} document${list.data.total === 1 ? '' : 's'} not posted`}
      right={canPost && <PrimaryButton disabled={Boolean(busy)} onClick={() => run(null)}>{busy === 'all' ? 'Posting…' : 'Post all'}</PrimaryButton>}
    >
      <p className="text-xs text-[color:var(--text-muted)]">
        These should be in the books but are not, so the trial balance leaves them out. Fix the reason (usually an account mapping below), then post them. Posting again never posts twice.
      </p>
      <ul className="text-xs space-y-0.5">
        {list.data.reasons.map((r) => (
          <li key={r.reason}><b>{r.count}</b> · {r.reason}</li>
        ))}
      </ul>
      <div className="max-h-72 overflow-y-auto">
        <table className="w-full text-xs">
          <thead className="text-[color:var(--text-muted)]"><tr><th className="text-left py-1">Document</th><th className="text-left">Why</th><th className="text-left">Last tried</th><th /></tr></thead>
          <tbody>
            {list.data.rows.map((r) => (
              <tr key={r._id} className="border-t border-[color:var(--border-subtle)]">
                <td className="py-1.5 pr-2">{r.label ?? r.sourceType}</td>
                <td className="pr-2">{r.kind === 'failed' && <StatusPill label="failed" tone="red" />} {r.reason}</td>
                <td className="pr-2 whitespace-nowrap">{r.lastAt ? fmtDate(r.lastAt) : ''}{r.attempts > 1 ? ` · ${r.attempts} tries` : ''}</td>
                <td className="text-right">{canPost && <GhostButton disabled={Boolean(busy)} onClick={() => run(r._id)}>{busy === r._id ? 'Posting…' : 'Post now'}</GhostButton>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {msg && <p className="text-xs">{msg}</p>}
    </Panel>
  );
}

// ── Settings ────────────────────────────────────────────────────────────────
export function BooksSettings() {
  const { token, user } = useAuth();
  const manage = canAny(user, A.chart);
  const settings = useData<Row>('/accounts/books/settings');
  const chart = useData<Row[]>('/accounts/books/chart');
  const [draft, setDraft] = useState<Row | null>(() => (settings.data ? { ...settings.data, newCategory: '' } : null));
  const [msg, setMsg] = useState('');
  // Fresh settings replace the draft (adjusted while rendering: AUT-69).
  const [draftFor, setDraftFor] = useState(settings.data);
  if (draftFor !== settings.data) {
    setDraftFor(settings.data);
    if (settings.data) setDraft({ ...settings.data, newCategory: '' });
  }
  if (!draft) return <SectionPage title="Books settings">{settings.error || 'Loading…'}</SectionPage>;
  const map = (draft.accountMap as Record<string, string>) ?? {};
  const catMap = (draft.expenseCategoryAccounts as Record<string, string>) ?? {};
  const cats = (draft.expenseCategories as string[]) ?? [];
  const accounts = chart.data ?? [];

  const save = async () => {
    if (!token) return;
    const { newCategory: _n, ...body } = draft;
    const r = await api.put('/accounts/books/settings', body, token);
    setMsg(r.success ? 'Saved.' : r.message ?? 'Failed');
    if (r.success) settings.reload();
    setTimeout(() => setMsg(''), 3000);
  };
  return (
    <SectionPage title="Books settings" subtitle="Which accounts automatic postings use, your expense categories and numbering.">
      <UnpostedPanel canPost={canAny(user, A.chart, A.journalManage)} />
      {accounts.length === 0 && (
        <Panel>
          <p className="text-sm">
            Your chart of accounts is empty. Create accounts under <b>Chart of accounts</b> (or load the optional starter chart) before mapping postings.
          </p>
        </Panel>
      )}
      <fieldset disabled={!manage} className="grid gap-4 lg:grid-cols-2">
        <Panel title="Posting accounts">
          {Object.keys(POSTING_LABELS).map((k) => (
            <Field key={k} label={POSTING_LABELS[k]}>
              <AccountSelect accounts={accounts} value={String(map[k] ?? '')} onChange={(v) => setDraft({ ...draft, accountMap: { ...map, [k]: v || null } })} />
            </Field>
          ))}
        </Panel>
        <div className="space-y-4">
          <Panel title="General">
            <Field label="Fiscal year starts (month)">
              <Select value={String(draft.fiscalYearStartMonth ?? 1)} onChange={(e) => setDraft({ ...draft, fiscalYearStartMonth: Number(e.target.value) })}>
                {Array.from({ length: 12 }, (_, i) => (
                  <option key={i + 1} value={i + 1}>
                    {new Date(2000, i, 1).toLocaleString(undefined, { month: 'long' })}
                  </option>
                ))}
              </Select>
            </Field>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={Boolean(draft.autoPost)} onChange={(e) => setDraft({ ...draft, autoPost: e.target.checked })} /> Post invoices, payments, expenses, bills and payroll to the ledger automatically
            </label>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Bill number prefix">
                <TextInput value={String(draft.billNumberPrefix ?? '')} onChange={(e) => setDraft({ ...draft, billNumberPrefix: e.target.value })} />
              </Field>
              <Field label="Credit note prefix">
                <TextInput value={String(draft.creditNotePrefix ?? '')} onChange={(e) => setDraft({ ...draft, creditNotePrefix: e.target.value })} />
              </Field>
              <Field label="Journal entry prefix">
                <TextInput value={String(draft.journalNumberPrefix ?? '')} onChange={(e) => setDraft({ ...draft, journalNumberPrefix: e.target.value })} />
              </Field>
            </div>
          </Panel>
          <Panel title="Expense categories">
            {cats.map((c) => (
              <div key={c} className="grid grid-cols-[8rem_1fr_auto] items-center gap-2">
                <span className="text-sm">{c.replace(/_/g, ' ')}</span>
                <AccountSelect accounts={accounts} filter={['expense', 'asset']} value={String(catMap[c] ?? '')} onChange={(v) => setDraft({ ...draft, expenseCategoryAccounts: { ...catMap, [c]: v || null } })} />
                <button className="text-rose-500 text-sm" onClick={() => setDraft({ ...draft, expenseCategories: cats.filter((x) => x !== c) })}>
                  ✕
                </button>
              </div>
            ))}
            <div className="flex gap-2">
              <TextInput placeholder="New category" value={String(draft.newCategory ?? '')} onChange={(e) => setDraft({ ...draft, newCategory: e.target.value })} />
              <GhostButton
                onClick={() => {
                  const c = String(draft.newCategory ?? '').trim().toLowerCase().replace(/\s+/g, '_');
                  if (c && !cats.includes(c)) setDraft({ ...draft, expenseCategories: [...cats, c], newCategory: '' });
                }}
              >
                Add
              </GhostButton>
            </div>
            <p className="text-[11px] text-[color:var(--text-muted)]">Unmapped categories post to the default expense account.</p>
          </Panel>
        </div>
      </fieldset>
      {manage && (
        <div className="flex items-center gap-3">
          <PrimaryButton onClick={save}>Save settings</PrimaryButton>
          {msg && <span className="text-sm text-[color:var(--text-muted)]">{msg}</span>}
        </div>
      )}
      <PeriodClose settings={settings.data as Row} fiscalYearStartMonth={Number(settings.data?.fiscalYearStartMonth ?? 4)} onChanged={settings.reload} />
    </SectionPage>
  );
}

/** Books closed through a day, and the year-end close (AUT-159). Only people with the period close permission can change them. */
function PeriodClose({ settings, fiscalYearStartMonth, onChanged }: { settings: Row | null; fiscalYearStartMonth: number; onChanged: () => void }) {
  const { token, user } = useAuth();
  const canClose = canAny(user, A.periodClose);
  const current = (settings?.booksClosedThrough as string | null) ?? null;
  const [date, setDate] = useState('');
  const [reason, setReason] = useState('');
  const [msg, setMsg] = useState('');
  // The last financial year that has ended is the one usually closed.
  const now = new Date();
  const thisStart = now.getUTCMonth() + 1 >= fiscalYearStartMonth ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
  const [year, setYear] = useState(thisStart - 1);
  const fyLabel = (y: number) => (fiscalYearStartMonth === 1 ? `FY${y}` : `FY${y}-${String((y + 1) % 100).padStart(2, '0')}`);
  const reopening = Boolean(current) && (!date || date < String(current));
  const setLock = async (closedThrough: string | null) => {
    if (!token) return;
    const r = await api.put('/accounts/books/settings/period-lock', { closedThrough, reason }, token);
    setMsg(r.success ? (closedThrough ? `Books closed through ${closedThrough}.` : 'All periods reopened.') : r.message ?? 'Failed');
    if (r.success) {
      setReason('');
      setDate('');
      onChanged();
    }
  };
  const closeYear = async () => {
    if (!token || !confirm(`Close ${fyLabel(year)}? Its income and expenses move into retained earnings in one entry dated the last day of the year.`)) return;
    const r = await api.post<Row>('/accounts/books/year-end-close', { startYear: year }, token);
    setMsg(r.success ? `${fyLabel(year)} closed: ${num(r.data?.profit)} moved to retained earnings.` : r.message ?? 'Failed');
  };
  return (
    <Panel title="Closed periods">
      <p className="text-sm">
        {current ? (
          <>
            The books are closed through <b>{fmtDate(current)}</b>. Manual entries on or before that day are refused, and automatic postings for those days go on the next open day with a note.
          </>
        ) : (
          'No period is closed. Entries can be posted on any date.'
        )}
      </p>
      {canClose ? (
        <div className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-[10rem_1fr_auto] items-end">
            <Field label="Close books through">
              <TextInput type="date" value={date} max={new Date().toISOString().slice(0, 10)} onChange={(e) => setDate(e.target.value)} />
            </Field>
            <Field label={reopening ? 'Reason for reopening (required)' : 'Note (optional)'}>
              <TextInput value={reason} onChange={(e) => setReason(e.target.value)} placeholder={reopening ? 'Why the period is reopened' : ''} />
            </Field>
            <div className="flex gap-2">
              <PrimaryButton disabled={!date || (reopening && reason.trim().length < 3)} onClick={() => setLock(date)}>
                {reopening ? 'Reopen to this day' : 'Close'}
              </PrimaryButton>
              {current && (
                <GhostButton disabled={reason.trim().length < 3} onClick={() => setLock(null)} title="Reopening needs a reason">
                  Reopen all
                </GhostButton>
              )}
            </div>
          </div>
          <div className="flex flex-wrap items-end gap-3 border-t border-[color:var(--border-subtle)] pt-3">
            <Field label="Year-end close">
              <Select value={String(year)} onChange={(e) => setYear(Number(e.target.value))}>
                {Array.from({ length: 6 }, (_, i) => thisStart - 1 - i).map((y) => (
                  <option key={y} value={y}>
                    {fyLabel(y)}
                  </option>
                ))}
              </Select>
            </Field>
            <GhostButton onClick={closeYear}>Close the year</GhostButton>
            <p className="text-[11px] text-[color:var(--text-muted)] basis-full">
              Moves the year's income and expenses into the retained earnings account chosen above. Running it again replaces the earlier closing entry while the year is still open.
            </p>
          </div>
        </div>
      ) : (
        <p className="text-[11px] text-[color:var(--text-muted)]">Closing and reopening periods needs the period close permission.</p>
      )}
      {msg && <p className="text-sm text-[color:var(--text-muted)]">{msg}</p>}
    </Panel>
  );
}

// ── Chart of accounts ───────────────────────────────────────────────────────
export function ChartOfAccounts() {
  const { token, user } = useAuth();
  const [key, setKey] = useState(0);
  return (
    <CrudPage
      key={key}
      title="Chart of accounts"
      subtitle="Your own account codes and names. Accounts with postings can be deactivated, not deleted."
      endpoint="/accounts/books/chart"
      managePermissions={[A.chart]}
      allowDelete={false}
      createLabel="New account"
      toolbar={
        canAny(user, A.chart) ? (
          <GhostButton
            onClick={async () => {
              if (!token || !confirm('Load a generic starter chart? Only works while the chart is empty.')) return;
              const r = await api.post('/accounts/books/chart/starter', {}, token);
              if (!r.success) alert(r.message);
              setKey((k) => k + 1);
            }}
          >
            Load starter chart
          </GhostButton>
        ) : null
      }
      columns={[
        { header: 'Code', render: (r) => <span className="font-mono">{String(r.code)}</span> },
        { header: 'Name', render: (r) => String(r.name) },
        { header: 'Type', render: (r) => <StatusPill label={String(r.type)} tone={({ asset: 'blue', liability: 'amber', equity: 'violet', income: 'green', expense: 'red' } as const)[String(r.type) as 'asset'] ?? 'slate'} /> },
        { header: 'Parent', render: (r) => String((r.parentId as Row)?.name ?? '') },
        { header: 'Active', render: (r) => (r.active === false ? 'No' : 'Yes') },
      ]}
      fields={[
        { key: 'code', label: 'Code', required: true },
        { key: 'name', label: 'Name', required: true },
        { key: 'type', label: 'Type', type: 'select', required: true, options: ['asset', 'liability', 'equity', 'income', 'expense'].map((v) => ({ value: v, label: v })) },
        { key: 'parentId', label: 'Parent account', type: 'select', optionsFrom: { endpoint: '/accounts/books/chart', label: 'name' } },
        { key: 'description', label: 'Description', type: 'textarea' },
        {
          key: 'cashFlowGroup',
          label: 'Cash flow statement',
          type: 'select',
          // AUT-167: empty means bank accounts are cash, equity is financing and the rest is operating.
          options: [
            { value: '', label: 'Automatic' },
            { value: 'cash', label: 'Cash (the money itself)' },
            { value: 'operating', label: 'Operating' },
            { value: 'investing', label: 'Investing (equipment, investments)' },
            { value: 'financing', label: 'Financing (loans, capital)' },
          ],
        },
        { key: 'active', label: 'Active', type: 'checkbox', defaultValue: true },
      ]}
    />
  );
}

// ── Journals ────────────────────────────────────────────────────────────────
/**
 * The row a link points at (?entry= on journals, ?bill= on bills, AUT-314): scrolled into view and marked once the
 * list has loaded. Bank match suggestions link here.
 */
function useLinkedRow(param: 'entry' | 'bill', loaded: boolean): string {
  const [params] = useSearchParams();
  const id = params.get(param) ?? '';
  useEffect(() => {
    if (loaded && id) document.getElementById(`${param}-${id}`)?.scrollIntoView?.({ block: 'center' });
  }, [loaded, id, param]);
  return id;
}

export function Journals() {
  const { token, user } = useAuth();
  const manage = canAny(user, A.journalManage);
  const [source, setSource] = useState('');
  const list = useData<{ data: Row[]; total: number }>(`/accounts/books/journals${source ? `?sourceType=${source}` : ''}`);
  const journals = list.data?.data ?? [];
  const linked = useLinkedRow('entry', Boolean(list.data));
  const chart = useData<Row[]>('/accounts/books/chart');
  const books = useData<Row>('/accounts/books/settings');
  const base = String(books.data?.baseCurrency ?? '');
  const [entry, setEntry] = useState<Row | null>(null);
  const lines = (entry?.lines as Row[]) ?? [];
  const dr = lines.reduce((s, l) => s + (Number(l.debit) || 0), 0);
  const cr = lines.reduce((s, l) => s + (Number(l.credit) || 0), 0);
  const save = async () => {
    if (!token || !entry) return;
    const r = await api.post('/accounts/books/journals', { ...entry, lines: lines.map((l) => ({ ...l, debit: Number(l.debit) || 0, credit: Number(l.credit) || 0 })) }, token);
    if (!r.success) return alert(r.message);
    setEntry(null);
    list.reload();
  };
  // A void needs a reason and posts a reversing entry, so earlier periods keep their figures (AUT-158).
  const voidEntry = async (id: string, number: string) => {
    if (!token) return;
    const reason = prompt(`Why is ${number} being voided? A reversing entry is posted today (or on the next open day if today is in a closed period).`);
    if (reason === null) return;
    if (reason.trim().length < 3) return alert('Give a reason for voiding this entry');
    const r = await api.post(`/accounts/books/journals/${id}/void`, { reason: reason.trim() }, token);
    if (!r.success) alert(r.message);
    list.reload();
  };
  return (
    <SectionPage
      title="Journal entries"
      subtitle="Automatic postings from invoices, payments, expenses, bills and payroll, plus manual adjustments."
      toolbar={
        <>
          <Select value={source} onChange={(e) => setSource(e.target.value)} className="w-40">
            <option value="">All sources</option>
            {['manual', 'reversal', 'invoice', 'payment', 'expense', 'expense_payment', 'bill', 'bill_payment', 'payroll', 'credit_note', 'bank', 'year_end_close'].map((s) => (
              <option key={s} value={s}>
                {s.replace(/_/g, ' ')}
              </option>
            ))}
          </Select>
          {manage && <PrimaryButton onClick={() => setEntry({ date: new Date().toISOString().slice(0, 10), memo: '', currency: base, lines: [{ accountId: '', debit: '', credit: '' }, { accountId: '', debit: '', credit: '' }] })}>Manual entry</PrimaryButton>}
        </>
      }
    >
      <div className="space-y-2">
        {journals.map((j) => (
          <details
            key={String(j._id)}
            id={`entry-${String(j._id)}`}
            open={linked === String(j._id) ? true : undefined}
            className={`rounded-xl border bg-[color:var(--bg-surface)] px-4 py-2.5 ${linked === String(j._id) ? 'border-[color:var(--accent)]' : 'border-[color:var(--border-subtle)]'}`}
          >
            <summary className="flex cursor-pointer flex-wrap items-center gap-3 text-sm">
              <span className="font-mono text-xs">{String(j.number)}</span>
              <span>{fmtDate(j.date)}</span>
              <span className="flex-1 truncate">{String(j.memo)}</span>
              <StatusPill label={String(j.sourceType)} tone="blue" />
              {j.status === 'void' && <StatusPill label="void" tone="red" />}
              {Boolean(j.reversedById) && <StatusPill label={`reversed by ${String((j.reversedById as Row)?.number ?? '')}`} tone="amber" />}
              {Boolean(j.reversesEntryId) && <StatusPill label={`reverses ${String((j.reversesEntryId as Row)?.number ?? '')}`} tone="amber" />}
              <span className="tabular-nums">
                {j.currency && j.currency !== base ? `${String(j.currency)} ` : ''}
                {num(((j.lines as Row[]) ?? []).reduce((s, l) => s + Number(l.debit || 0), 0))}
              </span>
              {Boolean(base) && j.currency !== base && (
                <span className="text-xs text-[color:var(--text-muted)] tabular-nums">
                  {j.baseCurrency === base ? `= ${base} ${num(((j.lines as Row[]) ?? []).reduce((s, l) => s + Number(l.baseDebit || 0), 0))} at ${String(j.exchangeRate)}` : `no ${base} rate yet`}
                </span>
              )}
            </summary>
            <table className="mt-2 w-full text-xs">
              <tbody>
                {((j.lines as Row[]) ?? []).map((l, i) => (
                  <tr key={i}>
                    <td className="py-1">{String((l.accountId as Row)?.code ?? '')} {String((l.accountId as Row)?.name ?? '')}</td>
                    <td className="py-1 text-[color:var(--text-muted)]">{String(l.description ?? '')}</td>
                    <td className="py-1 text-right tabular-nums">{Number(l.debit) ? num(l.debit) : ''}</td>
                    <td className="py-1 text-right tabular-nums">{Number(l.credit) ? num(l.credit) : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {Boolean(j.voidReason) && <p className="mt-1 text-xs text-[color:var(--text-muted)]">Reason: {String(j.voidReason)}</p>}
            {manage && j.status !== 'void' && !j.reversedById && j.sourceType === 'manual' && (
              <button className="mt-1 text-xs text-rose-500 hover:underline" onClick={() => voidEntry(String(j._id), String(j.number))}>
                Void with a reversing entry
              </button>
            )}
            {j.status !== 'void' && !j.reversedById && !['manual', 'reversal', 'year_end_close'].includes(String(j.sourceType)) && (
              <p className="mt-1 text-[11px] text-[color:var(--text-muted)]">Posted automatically. To undo it, void or correct its {String(j.sourceType).replace(/_/g, ' ')}.</p>
            )}
          </details>
        ))}
        {list.data && journals.length === 0 && <p className="text-sm text-[color:var(--text-muted)]">No entries.</p>}
        {list.error && <p className="text-sm text-rose-500">{list.error}</p>}
      </div>
      {entry && (
        <Modal
          wide
          title="Manual journal entry"
          onClose={() => setEntry(null)}
          footer={
            <>
              <span className={`mr-auto text-sm ${Math.abs(dr - cr) < 0.005 ? 'text-emerald-600' : 'text-rose-500'}`}>
                Dr {num(dr)} · Cr {num(cr)}
              </span>
              <GhostButton onClick={() => setEntry(null)}>Cancel</GhostButton>
              <PrimaryButton disabled={Math.abs(dr - cr) >= 0.005 || dr === 0} onClick={save}>
                Post
              </PrimaryButton>
            </>
          }
        >
          <div className="grid grid-cols-[10rem_6rem_1fr] gap-3">
            <Field label="Date">
              <TextInput type="date" value={String(entry.date)} onChange={(e) => setEntry({ ...entry, date: e.target.value })} />
            </Field>
            <Field label="Currency">
              <TextInput value={String(entry.currency ?? '')} maxLength={3} onChange={(e) => setEntry({ ...entry, currency: e.target.value.toUpperCase() })} />
            </Field>
            <Field label="Memo">
              <TextInput value={String(entry.memo)} onChange={(e) => setEntry({ ...entry, memo: e.target.value })} />
            </Field>
          </div>
          {lines.map((l, i) => {
            const upd = (p: Row) => setEntry({ ...entry, lines: lines.map((x, j) => (j === i ? { ...x, ...p } : x)) });
            return (
              <div key={i} className="grid grid-cols-[1fr_7rem_7rem_auto] gap-2">
                <AccountSelect accounts={chart.data ?? []} value={String(l.accountId)} onChange={(v) => upd({ accountId: v })} />
                <TextInput type="number" step="any" placeholder="Debit" value={String(l.debit)} onChange={(e) => upd({ debit: e.target.value, credit: '' })} />
                <TextInput type="number" step="any" placeholder="Credit" value={String(l.credit)} onChange={(e) => upd({ credit: e.target.value, debit: '' })} />
                <button className="text-rose-500" onClick={() => setEntry({ ...entry, lines: lines.filter((_, j) => j !== i) })}>
                  ✕
                </button>
              </div>
            );
          })}
          <GhostButton onClick={() => setEntry({ ...entry, lines: [...lines, { accountId: '', debit: '', credit: '' }] })}>+ Line</GhostButton>
        </Modal>
      )}
    </SectionPage>
  );
}

// ── Financial statements ─────────────────────────────────────────────────────
function StatementTable({ rows, total, totalLabel }: { rows: Row[]; total?: number; totalLabel?: string }) {
  return (
    <table className="w-full text-sm">
      <tbody>
        {rows.map((r) => (
          <tr key={String(r.accountId)} className="border-b border-[color:var(--border-subtle)]">
            <td className="py-1.5 font-mono text-xs w-20">{String(r.code)}</td>
            <td className="py-1.5">{String(r.name)}</td>
            <td className="py-1.5 text-right tabular-nums">{num(r.balance)}</td>
          </tr>
        ))}
        {total !== undefined && (
          <tr className="font-semibold">
            <td />
            <td className="py-1.5">{totalLabel}</td>
            <td className="py-1.5 text-right tabular-nums">{num(total)}</td>
          </tr>
        )}
      </tbody>
    </table>
  );
}

type ReportTab = 'pl' | 'bs' | 'tb' | 'cf' | 'proj' | 'cmp' | 'bud' | 'tax' | 'gst';
/** The export name of each report (AUT-167); the comparison has its own buttons. */
const EXPORT_KEY: Partial<Record<ReportTab, string>> = { pl: 'profit-loss', bs: 'balance-sheet', tb: 'trial-balance', cf: 'cash-flow', proj: 'profit-loss-by-project' };

export function FinancialReports() {
  const { user } = useAuth();
  const today = new Date().toISOString().slice(0, 10);
  // A project's own profit and loss can be opened from its overview: ?tab=proj&projectId=…
  const linked = new URLSearchParams(typeof window === 'undefined' ? '' : window.location.search);
  const [tab, setTab] = useState<ReportTab>(linked.get('tab') === 'proj' ? 'proj' : 'pl');
  const [from, setFrom] = useState(new Date(new Date().getFullYear(), 0, 1).toISOString().slice(0, 10));
  const [to, setTo] = useState(today);
  const path =
    ({ pl: `/accounts/books/reports/profit-loss?from=${from}&to=${to}`, bs: `/accounts/books/reports/balance-sheet?to=${to}`, tb: `/accounts/books/reports/trial-balance?to=${to}`, tax: `/accounts/books/reports/tax?from=${from}&to=${to}` } as Partial<Record<ReportTab, string>>)[tab] ?? null;
  const exportKey = EXPORT_KEY[tab];
  const pointInTime = tab === 'bs' || tab === 'tb';
  const { data, error } = useData<Row>(path);
  const periods = useData<{ presets: Array<{ key: string; label: string; from: string; to: string }> }>('/accounts/books/reports/periods');
  const preset = (periods.data?.presets ?? []).find((p) => p.from === from && p.to === to)?.key ?? '';
  return (
    <SectionPage
      title="Financial statements"
      subtitle="Generated from posted journal entries."
      toolbar={
        <>
          {(periods.data?.presets?.length ?? 0) > 0 && (
            <Select
              value={preset}
              className="w-56"
              onChange={(e) => {
                const p = periods.data?.presets.find((x) => x.key === e.target.value);
                if (p) {
                  setFrom(p.from);
                  setTo(p.to);
                }
              }}
            >
              <option value="">Custom dates</option>
              {periods.data!.presets.map((p) => (
                <option key={p.key} value={p.key}>
                  {p.label}
                </option>
              ))}
            </Select>
          )}
          {!pointInTime && <TextInput type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="w-40" />}
          <TextInput type="date" value={to} onChange={(e) => setTo(e.target.value)} className="w-40" />
          {exportKey && <ExportButtons report={exportKey} query={pointInTime ? { to } : { from, to }} />}
          <GhostButton onClick={() => window.print()}>Print</GhostButton>
        </>
      }
    >
      <div className="flex gap-1 border-b border-[color:var(--border-subtle)]">
        {(
          [
            ['pl', 'Profit & loss'],
            ['bs', 'Balance sheet'],
            ['tb', 'Trial balance'],
            ['cf', 'Cash flow'],
            ['proj', 'By project'],
            ['cmp', 'Compare'],
            ['bud', 'Budget vs actual'],
            ['tax', 'Tax summary'],
            ['gst', 'GST returns'],
          ] as const
        ).map(([k, l]) => (
          <button key={k} onClick={() => setTab(k)} className={`px-3 py-2 text-sm -mb-px border-b-2 ${tab === k ? 'border-[color:var(--accent)] font-semibold' : 'border-transparent text-[color:var(--text-muted)]'}`}>
            {l}
          </button>
        ))}
      </div>
      {error && path && <p className="text-sm text-rose-500">{error}</p>}
      {tab === 'cf' && <CashFlowReport from={from} to={to} />}
      {tab === 'proj' && <ProjectProfitReport from={from} to={to} projectId={linked.get('projectId') ?? undefined} />}
      {tab === 'cmp' && <CompareReport from={from} to={to} />}
      {tab === 'bud' && <BudgetReport from={from} to={to} canEdit={canAny(user, A.chart)} />}
      {tab === 'gst' && <GstReturnsReport />}
      {data && path && tab !== 'tax' && <CurrencyNotes data={data} />}
      {data && tab === 'pl' && (
        <div className="grid gap-4 lg:grid-cols-2">
          <Panel title="Income">
            <StatementTable rows={(data.income as Row[]) ?? []} total={Number(data.totalIncome)} totalLabel="Total income" />
          </Panel>
          <Panel title="Expenses">
            <StatementTable rows={(data.expense as Row[]) ?? []} total={Number(data.totalExpense)} totalLabel="Total expenses" />
          </Panel>
          <Panel>
            <div className="flex justify-between text-lg font-bold">
              <span>Net profit</span>
              <span className={Number(data.netProfit) < 0 ? 'text-rose-500' : 'text-emerald-600'}>{num(data.netProfit)}</span>
            </div>
          </Panel>
        </div>
      )}
      {data && tab === 'bs' && (
        <div className="grid gap-4 lg:grid-cols-2">
          <Panel title="Assets">
            <StatementTable rows={(data.assets as Row[]) ?? []} total={Number(data.totalAssets)} totalLabel="Total assets" />
          </Panel>
          <div className="space-y-4">
            <Panel title="Liabilities">
              <StatementTable rows={(data.liabilities as Row[]) ?? []} total={Number(data.totalLiabilities)} totalLabel="Total liabilities" />
            </Panel>
            <Panel title="Equity">
              <StatementTable rows={[...((data.equity as Row[]) ?? []), { accountId: 'retained', code: '', name: 'Retained earnings (current)', balance: data.retainedEarnings }]} total={Number(data.totalEquity)} totalLabel="Total equity" />
            </Panel>
            <StatusPill label={data.balanced ? 'balanced' : 'out of balance'} tone={data.balanced ? 'green' : 'red'} />
          </div>
        </div>
      )}
      {data && tab === 'tb' && (
        <Panel>
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-[11px] uppercase text-[color:var(--text-muted)]">
                <th className="py-1.5">Code</th>
                <th>Account</th>
                <th className="text-right">Debit</th>
                <th className="text-right">Credit</th>
              </tr>
            </thead>
            <tbody>
              {((data.rows as Row[]) ?? []).map((r) => (
                <tr key={String(r.accountId)} className="border-b border-[color:var(--border-subtle)]">
                  <td className="py-1.5 font-mono text-xs">{String(r.code)}</td>
                  <td>{String(r.name)}</td>
                  <td className="text-right tabular-nums">{num(r.debit)}</td>
                  <td className="text-right tabular-nums">{num(r.credit)}</td>
                </tr>
              ))}
              <tr className="font-semibold">
                <td />
                <td className="py-1.5">Total</td>
                <td className="text-right tabular-nums">{num(data.totalDebit)}</td>
                <td className="text-right tabular-nums">{num(data.totalCredit)}</td>
              </tr>
            </tbody>
          </table>
        </Panel>
      )}
      {data && tab === 'tax' && (
        <Panel>
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-[11px] uppercase text-[color:var(--text-muted)]">
                <th className="py-1.5">Rate</th>
                <th className="text-right">Taxable sales</th>
                <th className="text-right">Output tax</th>
                <th className="text-right">Taxable purchases</th>
                <th className="text-right">Input tax</th>
              </tr>
            </thead>
            <tbody>
              {((data.rows as Row[]) ?? []).map((r) => (
                <tr key={String(r.rate)} className="border-b border-[color:var(--border-subtle)]">
                  <td className="py-1.5">{String(r.rate)}%</td>
                  <td className="text-right tabular-nums">{num(r.taxableSales)}</td>
                  <td className="text-right tabular-nums">{num(r.outputTax)}</td>
                  <td className="text-right tabular-nums">{num(r.taxablePurchases)}</td>
                  <td className="text-right tabular-nums">{num(r.inputTax)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-2 text-sm">
            <div>Credit-note tax: <b>{num(data.creditNoteTax)}</b></div>
            <div>Output tax: <b>{num(data.outputTax)}</b></div>
            <div>Input tax: <b>{num(data.inputTax)}</b></div>
            <div>Net payable: <b>{num(data.netPayable)}</b></div>
          </div>
          {/* AUT-439: documents with no exchange rate to the base currency are left out of the totals. */}
          {Array.isArray(data.unconverted) && data.unconverted.length > 0 && (
            <p className="pt-2 text-[12px] text-amber-400">
              Left out, with no exchange rate to {String(data.baseCurrency ?? 'the base currency')} on their date:{' '}
              {(data.unconverted as Array<{ number: string; currency: string }>).map((d) => `${d.number} (${d.currency})`).join(', ')}
            </p>
          )}
        </Panel>
      )}
    </SectionPage>
  );
}

/** Base currency, entries that can't be converted yet, and revaluation of foreign balances (AUT-157). */
function CurrencyNotes({ data }: { data: Row }) {
  const { token, user } = useAuth();
  const [day, setDay] = useState(new Date().toISOString().slice(0, 10));
  const [msg, setMsg] = useState('');
  const warnings = (data.warnings as string[]) ?? [];
  const apart = (data.unconverted as Array<{ currency: string; entries: number; rows: Row[] }>) ?? [];
  const revalue = async () => {
    if (!token || !confirm(`Revalue foreign-currency invoices, bills and bank accounts at the ${day} rates? The entry is reversed the next day.`)) return;
    const r = await api.post<Row>('/accounts/books/fx/revalue', { asOf: day }, token);
    if (!r.success) return setMsg(r.message ?? 'Failed');
    const missing = (r.data?.missingRates as string[]) ?? [];
    setMsg(`${(r.data?.items as Row[])?.length ? `Net ${Number(r.data?.net) >= 0 ? 'gain' : 'loss'} of ${String(r.data?.baseCurrency)} ${num(Math.abs(Number(r.data?.net)))} posted.` : 'Nothing to revalue.'}${missing.length ? ` No rate on that day for ${missing.join(', ')}.` : ''}`);
  };
  return (
    <div className="space-y-2">
      <p className="text-xs text-[color:var(--text-muted)]">
        Amounts in {String(data.baseCurrency ?? '')}, the base currency, at each entry's exchange rate on its date.
      </p>
      {warnings.map((w) => (
        <p key={w} className="rounded-xl border border-amber-400/50 bg-amber-500/10 px-3 py-2 text-sm">
          {w}
        </p>
      ))}
      {apart.length > 0 && (
        <Panel title="Not converted yet">
          {apart.map((g) => (
            <table key={g.currency} className="w-full text-sm">
              <thead>
                <tr className="text-left text-[11px] uppercase text-[color:var(--text-muted)]">
                  <th className="py-1.5" colSpan={2}>
                    {g.currency} · {g.entries} {g.entries === 1 ? 'entry' : 'entries'}
                  </th>
                  <th className="text-right">Debit</th>
                  <th className="text-right">Credit</th>
                </tr>
              </thead>
              <tbody>
                {g.rows.map((r) => (
                  <tr key={String(r.accountId)} className="border-b border-[color:var(--border-subtle)]">
                    <td className="py-1.5 font-mono text-xs w-20">{String(r.code)}</td>
                    <td>{String(r.name)}</td>
                    <td className="text-right tabular-nums">{num(r.debit)}</td>
                    <td className="text-right tabular-nums">{num(r.credit)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ))}
        </Panel>
      )}
      {canAny(user, A.journalManage) && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-[color:var(--text-muted)]">Revalue foreign balances on</span>
          <TextInput type="date" value={day} onChange={(e) => setDay(e.target.value)} className="w-40" />
          <GhostButton onClick={revalue}>Revalue</GhostButton>
          {msg && <span className="text-[color:var(--text-muted)]">{msg}</span>}
        </div>
      )}
    </div>
  );
}

// ── Vendor bills ────────────────────────────────────────────────────────────
const PAY_METHODS: Record<string, string> = { bank_transfer: 'Bank transfer', cheque: 'Cheque', cash: 'Cash', card: 'Card', upi: 'UPI', direct_debit: 'Direct debit', other: 'Other' };

/** Payment runs, vendor credits and payables ageing, under the bills (AUT-166). */
function PayablesExtras({ canPay, canApprove, canManage, myId, vendors, banks, onChange }: { canPay: boolean; canApprove: boolean; canManage: boolean; myId: string; vendors: Row[]; banks: Row[]; onChange: () => void }) {
  const { token } = useAuth();
  const [asOf, setAsOf] = useState('');
  const ageing = useData<{ asOf: string; buckets: string[]; rows: Row[]; totals: Row[] }>(`/accounts/books/reports/payables-ageing${asOf ? `?asOf=${asOf}` : ''}`);
  const runs = useData<Row[]>(canPay || canApprove ? '/accounts/books/payment-runs' : null);
  const credits = useData<Row[]>('/accounts/books/vendor-credits');
  const formats = useData<Row[]>(canPay ? '/accounts/books/payment-runs/bank-formats' : null);
  const [newRun, setNewRun] = useState<{ bankAccountId: string; payDate: string; method: string } | null>(null);
  const [newCredit, setNewCredit] = useState<Row | null>(null);
  const call = async (path: string, body: Row = {}) => {
    if (!token) return null;
    const r = await api.post<Row>(path, body, token);
    if (!r.success) {
      alert(r.message);
      return null;
    }
    runs.reload();
    credits.reload();
    ageing.reload();
    onChange();
    return r.data ?? null;
  };
  const download = async (run: Row) => {
    const fmt = (formats.data ?? []).length ? prompt(`Bank file format: type the number\n0. Generic CSV\n${(formats.data ?? []).map((f, i) => `${i + 1}. ${String(f.name)}`).join('\n')}`, '0') : '0';
    if (fmt === null) return;
    const chosen = (formats.data ?? [])[Number(fmt) - 1];
    const f = (await call(`/accounts/books/payment-runs/${run._id}/file`, { formatId: chosen ? chosen._id : 'generic' })) as { fileName: string; mimeType: string; content: string } | null;
    if (!f) return;
    const url = URL.createObjectURL(new Blob([f.content], { type: f.mimeType }));
    const a = document.createElement('a');
    a.href = url;
    a.download = f.fileName;
    a.click();
    URL.revokeObjectURL(url);
  };
  const applyCredit = async (c: Row) => {
    const bill = prompt(`Apply ${String(c.number)} to which bill? Type its number (for example BILL-00012)`);
    if (!bill || !token) return;
    const found = await api.get<Row[]>(`/accounts/books/bills?status=approved&vendorAccountId=${String((c.vendorAccountId as Row)?._id ?? c.vendorAccountId)}`, token);
    const target = (found.data ?? []).find((b) => String(b.number).toLowerCase() === bill.trim().toLowerCase());
    if (!target) return alert(`No approved bill ${bill} from this vendor`);
    const left = Number(c.amount) - Number(c.amountApplied || 0);
    const amount = prompt('Amount to apply', String(Math.round(left * 100) / 100));
    if (amount === null) return;
    await call(`/accounts/books/vendor-credits/${c._id}/apply`, { billId: target._id, amount: Number(amount) });
  };
  const bucketLabel: Record<string, string> = { current: 'Current', '1-30': '1–30', '31-60': '31–60', '61-90': '61–90', '90+': '90+' };
  return (
    <div className="grid gap-4 xl:grid-cols-2">
      {(canPay || canApprove) && (
        <Panel title="Payment runs" right={canPay && <PrimaryButton onClick={() => setNewRun({ bankAccountId: String(banks[0]?._id ?? ''), payDate: new Date().toISOString().slice(0, 10), method: 'bank_transfer' })}>New run</PrimaryButton>}>
          <p className="text-xs text-[color:var(--text-muted)]">Pick the approved bills due by a day, have someone else approve the run, download the bank file, then mark it paid to record a payment on each bill.</p>
          {newRun && (
            <div className="flex flex-wrap items-end gap-2">
              <Field label="Pay from">
                <Select value={newRun.bankAccountId} onChange={(e) => setNewRun({ ...newRun, bankAccountId: e.target.value })}>
                  {banks.map((b) => <option key={String(b._id)} value={String(b._id)}>{String(b.name)} ({String(b.currency)})</option>)}
                </Select>
              </Field>
              <Field label="Pay on (bills due by then)"><TextInput type="date" value={newRun.payDate} onChange={(e) => setNewRun({ ...newRun, payDate: e.target.value })} /></Field>
              <Field label="Method">
                <Select value={newRun.method} onChange={(e) => setNewRun({ ...newRun, method: e.target.value })}>{Object.entries(PAY_METHODS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select>
              </Field>
              <PrimaryButton onClick={async () => { if (await call('/accounts/books/payment-runs', newRun)) setNewRun(null); }}>Make run</PrimaryButton>
              <GhostButton onClick={() => setNewRun(null)}>Cancel</GhostButton>
            </div>
          )}
          <table className="w-full text-xs">
            <tbody>
              {(runs.data ?? []).map((r) => (
                <tr key={String(r._id)} className="border-t border-[color:var(--border-subtle)]">
                  <td className="py-1.5 font-mono">{String(r.number)}</td>
                  <td>{fmtDate(r.payDate)} · {((r.items as Row[]) ?? []).length} bills</td>
                  <td className="tabular-nums">{String(r.currency)} {num(r.total)}</td>
                  <td><StatusPill label={String(r.status).replace('_', ' ')} tone={({ draft: 'amber', pending_approval: 'amber', approved: 'blue', paid: 'green', cancelled: 'slate' } as const)[String(r.status) as 'draft'] ?? 'slate'} /></td>
                  <td className="text-right space-x-2 whitespace-nowrap">
                    {canPay && r.status === 'draft' && <button className="text-[color:var(--accent)]" onClick={() => call(`/accounts/books/payment-runs/${r._id}/status`, { status: 'pending_approval' })}>Send for approval</button>}
                    {canApprove && r.status === 'pending_approval' && String(r.createdBy) !== myId && String(r.submittedBy) !== myId && <button className="text-[color:var(--accent)]" onClick={() => call(`/accounts/books/payment-runs/${r._id}/status`, { status: 'approved' })}>Approve</button>}
                    {canApprove && r.status === 'pending_approval' && <button className="text-[color:var(--text-muted)]" onClick={() => call(`/accounts/books/payment-runs/${r._id}/status`, { status: 'draft' })}>Send back</button>}
                    {canPay && (r.status === 'approved' || r.status === 'paid') && <button className="text-[color:var(--accent)]" onClick={() => download(r)}>Bank file</button>}
                    {canPay && r.status === 'approved' && <button className="text-emerald-600" onClick={() => { if (confirm(`Mark ${String(r.number)} paid? A payment is recorded on each bill.`)) call(`/accounts/books/payment-runs/${r._id}/paid`); }}>Mark paid</button>}
                    {canPay && ['draft', 'pending_approval', 'approved'].includes(String(r.status)) && <button className="text-rose-500" onClick={() => call(`/accounts/books/payment-runs/${r._id}/status`, { status: 'cancelled' })}>Cancel</button>}
                  </td>
                </tr>
              ))}
              {runs.data?.length === 0 && <tr><td className="py-2 text-[color:var(--text-muted)]">No payment runs yet.</td></tr>}
            </tbody>
          </table>
        </Panel>
      )}
      <Panel title="Vendor credits" right={canManage && <PrimaryButton onClick={() => setNewCredit({ vendorAccountId: '', amount: '', currency: baseCurrency(), date: new Date().toISOString().slice(0, 10), vendorCreditRef: '', reason: '' })}>New credit</PrimaryButton>}>
        {newCredit && (
          <div className="grid gap-2 sm:grid-cols-3">
            <Field label="Vendor">
              <Select value={String(newCredit.vendorAccountId)} onChange={(e) => setNewCredit({ ...newCredit, vendorAccountId: e.target.value })}>
                <option value="">Choose…</option>
                {vendors.map((v) => <option key={String(v._id)} value={String(v._id)}>{String(v.name)}</option>)}
              </Select>
            </Field>
            <Field label="Amount"><TextInput type="number" value={String(newCredit.amount)} onChange={(e) => setNewCredit({ ...newCredit, amount: e.target.value })} /></Field>
            <Field label="Currency"><TextInput value={String(newCredit.currency)} onChange={(e) => setNewCredit({ ...newCredit, currency: e.target.value.toUpperCase() })} /></Field>
            <Field label="Date"><TextInput type="date" value={String(newCredit.date)} onChange={(e) => setNewCredit({ ...newCredit, date: e.target.value })} /></Field>
            <Field label="Vendor's credit note number"><TextInput value={String(newCredit.vendorCreditRef)} onChange={(e) => setNewCredit({ ...newCredit, vendorCreditRef: e.target.value })} /></Field>
            <Field label="Reason"><TextInput value={String(newCredit.reason)} onChange={(e) => setNewCredit({ ...newCredit, reason: e.target.value })} /></Field>
            <div className="flex gap-2 sm:col-span-3">
              <PrimaryButton onClick={async () => { if (await call('/accounts/books/vendor-credits', { ...newCredit, amount: Number(newCredit.amount) })) setNewCredit(null); }}>Save credit</PrimaryButton>
              <GhostButton onClick={() => setNewCredit(null)}>Cancel</GhostButton>
            </div>
          </div>
        )}
        <table className="w-full text-xs">
          <tbody>
            {(credits.data ?? []).map((c) => (
              <tr key={String(c._id)} className="border-t border-[color:var(--border-subtle)]">
                <td className="py-1.5 font-mono">{String(c.number)}</td>
                <td>{String((c.vendorAccountId as Row)?.name ?? '—')}</td>
                <td className="tabular-nums">{String(c.currency)} {num(c.amount)}{Number(c.amountApplied) > 0 && <span className="text-[color:var(--text-muted)]"> · {num(c.amountApplied)} used</span>}</td>
                <td><StatusPill label={String(c.status)} tone={({ open: 'blue', applied: 'green', void: 'slate' } as const)[String(c.status) as 'open'] ?? 'slate'} /></td>
                <td className="text-right space-x-2">
                  {(canManage || canPay) && c.status === 'open' && <button className="text-[color:var(--accent)]" onClick={() => applyCredit(c)}>Apply to bill</button>}
                  {canManage && c.status === 'open' && !Number(c.amountApplied) && <button className="text-rose-500" onClick={() => { const reason = prompt('Why is this credit being voided?'); if (reason) call(`/accounts/books/vendor-credits/${c._id}/void`, { reason }); }}>Void</button>}
                </td>
              </tr>
            ))}
            {credits.data?.length === 0 && <tr><td className="py-2 text-[color:var(--text-muted)]">No vendor credits.</td></tr>}
          </tbody>
        </table>
      </Panel>
      <div className="xl:col-span-2">
        <Panel title="Payables ageing" right={<TextInput type="date" value={asOf || ageing.data?.asOf || ''} onChange={(e) => setAsOf(e.target.value)} className="w-40" />}>
          {!ageing.data ? <p className="text-xs">Loading…</p> : ageing.data.rows.length === 0 ? <p className="text-xs text-[color:var(--text-muted)]">Nothing owed to vendors on {ageing.data.asOf}.</p> : (
            <table className="w-full text-xs">
              <thead className="text-[color:var(--text-muted)]">
                <tr><th className="text-left py-1">Vendor</th><th className="text-left">Currency</th>{ageing.data.buckets.map((b) => <th key={b} className="text-right">{bucketLabel[b] ?? b}</th>)}<th className="text-right">Total</th></tr>
              </thead>
              <tbody>
                {ageing.data.rows.map((r) => (
                  <tr key={`${String(r.vendorAccountId)}:${String(r.currency)}`} className="border-t border-[color:var(--border-subtle)]">
                    <td className="py-1.5">{String(r.vendor)} <span className="text-[color:var(--text-muted)]">({String(r.bills)})</span></td>
                    <td>{String(r.currency)}</td>
                    {ageing.data!.buckets.map((b) => <td key={b} className={`text-right tabular-nums ${b !== 'current' && Number(r[b]) > 0 ? 'text-rose-500' : ''}`}>{Number(r[b]) ? num(r[b]) : ''}</td>)}
                    <td className="text-right tabular-nums font-semibold">{num(r.total)}</td>
                  </tr>
                ))}
                {ageing.data.totals.map((t) => (
                  <tr key={String(t.currency)} className="border-t-2 border-[color:var(--border-subtle)] font-semibold">
                    <td className="py-1.5">Total</td>
                    <td>{String(t.currency)}</td>
                    {ageing.data!.buckets.map((b) => <td key={b} className="text-right tabular-nums">{num(t[b])}</td>)}
                    <td className="text-right tabular-nums">{num(t.total)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Panel>
      </div>
    </div>
  );
}

export function VendorBills() {
  const { token, user } = useAuth();
  const manage = canAny(user, A.billManage);
  // Entering, approving and paying are separate rights, and whoever entered a bill can't approve it (AUT-161).
  const approve = canAny(user, A.billApprove);
  const pay = canAny(user, A.billPay);
  const myId = user?.id ?? '';
  const [status, setStatus] = useState('');
  const list = useData<Row[]>(`/accounts/books/bills${status ? `?status=${status}` : ''}`);
  const linked = useLinkedRow('bill', Boolean(list.data));
  const vendors = useData<Row[]>(manage ? '/procurement/vendors' : null);
  const pos = useData<Row[]>(manage ? '/procurement/pos' : null);
  const chart = useData<Row[]>(manage ? '/accounts/books/chart' : null);
  const [bill, setBill] = useState<Row | null>(null);
  const lines = (bill?.lines as Row[]) ?? [];
  /** The bill being paid and how (AUT-166). */
  const [paying, setPaying] = useState<{ bill: Row; amount: string; date: string; method: string; bankAccountId: string; reference: string; fees: string } | null>(null);
  const banks = useData<Row[]>(pay ? '/accounts/books/banks' : null);
  const recordPayment = async () => {
    if (!token || !paying) return;
    const { bill: b, ...body } = paying;
    const r = await api.post(`/accounts/books/bills/${b._id}/pay`, { ...body, amount: Number(body.amount), fees: Number(body.fees) || 0, bankAccountId: body.bankAccountId || undefined }, token);
    if (!r.success) return alert(r.message);
    setPaying(null);
    list.reload();
  };
  /** A bill read by AI (AUT-117): what it was sure of, until the person changes the field. */
  const [read, setRead] = useState<BillRead | null>(null);
  const [reading, setReading] = useState(false);
  const [changed, setChanged] = useState<Set<string>>(new Set());
  const edit = (patch: Row) => {
    setBill((b) => (b ? { ...b, ...patch } : b));
    setChanged((c) => new Set([...c, ...Object.keys(patch)]));
  };
  const readOf = <K extends keyof BillRead['fields']>(key: K, formKey: string) => (read && !changed.has(formKey) ? read.fields[key] : undefined);
  const closeBill = () => {
    setBill(null);
    setRead(null);
  };
  const readBill = async (file: File | undefined) => {
    if (!token || !file || !bill) return;
    setReading(true);
    const r = await financeCaptureApi.readBill(file, token);
    setReading(false);
    if (!r.success || !r.data) return alert(r.message ?? 'The bill could not be read');
    const d = r.data;
    const v = d.fields;
    setRead(d);
    setChanged(new Set());
    setBill((b) => ({
      ...(b ?? {}),
      captureId: d.captureId,
      vendorAccountId: v.vendor.value?.id ?? '',
      purchaseOrderId: v.purchaseOrder.value?.id ?? '',
      billDate: v.billDate.value ?? b?.billDate ?? '',
      dueDate: v.dueDate.value ?? '',
      vendorBillRef: v.vendorBillRef.value ?? '',
      currency: v.currency.value ?? '',
      lines: v.lines.length ? v.lines.map((l) => ({ description: l.description, quantity: l.quantity, unitPrice: l.unitPrice, taxRate: l.taxRate, accountId: '', low: l.low })) : ((b?.lines as Row[]) ?? []),
      attachmentUrls: [...(((b?.attachmentUrls as string[]) ?? [])), d.file.url],
    }));
  };
  const act = async (b: Row, body: Row, path = '') => {
    if (!token) return;
    const r = path ? await api.post(`/accounts/books/bills/${b._id}${path}`, body, token) : await api.patch(`/accounts/books/bills/${b._id}`, body, token);
    if (!r.success) alert(r.message);
    list.reload();
  };
  const save = async () => {
    if (!token || !bill) return;
    const r = await api.post('/accounts/books/bills', { ...bill, lines: lines.filter((l) => String(l.description ?? '').trim()).map(({ low: _low, ...l }) => ({ ...l, quantity: Number(l.quantity) || 1, unitPrice: Number(l.unitPrice) || 0, taxRate: Number(l.taxRate) || 0, accountId: l.accountId || undefined })) }, token);
    if (!r.success) return alert(r.message);
    closeBill();
    list.reload();
  };
  const listed = Array.isArray(vendors.data) ? vendors.data : ((vendors.data as unknown as Row)?.items as Row[]) ?? [];
  // A bill can be read as coming from an account that is not marked as a vendor yet.
  const matched = read?.fields.vendor.value;
  const vendorRows = matched && !listed.some((v) => String(v._id) === matched.id) ? [...listed, { _id: matched.id, name: matched.name }] : listed;
  // Only approved, ordered or received POs can be billed (AUT-198).
  const poRows = (Array.isArray(pos.data) ? pos.data : ((pos.data as unknown as Row)?.items as Row[]) ?? []).filter((p) =>
    ['approved', 'ordered', 'partially_received', 'received'].includes(String(p.status)) || String(p._id) === String(bill?.purchaseOrderId ?? '')
  );
  /** Approving a bill that goes over its PO means accepting the differences it lists (AUT-198). */
  const approveBill = (b: Row) => {
    const over = (b.matchExceptions as string[] | undefined) ?? [];
    if (!over.length) return act(b, { status: 'approved' });
    if (!confirm(`This bill goes over its purchase order:\n\n${over.join('\n')}\n\nApprove it and accept the differences?`)) return;
    return act(b, { status: 'approved', acceptMatchExceptions: true });
  };
  return (
    <SectionPage
      title="Vendor bills"
      subtitle="Accounts payable: record supplier bills (optionally from a purchase order), send them for approval, and pay them once someone else approves."
      toolbar={
        <>
          <Select value={status} onChange={(e) => setStatus(e.target.value)} className="w-36">
            <option value="">All</option>
            {['draft', 'pending_approval', 'approved', 'paid', 'void'].map((s) => (
              <option key={s} value={s}>
                {s.replace('_', ' ')}
              </option>
            ))}
          </Select>
          {manage && <PrimaryButton onClick={() => setBill({ vendorAccountId: '', purchaseOrderId: '', billDate: new Date().toISOString().slice(0, 10), dueDate: '', vendorBillRef: '', currency: '', lines: [{ description: '', quantity: 1, unitPrice: '', taxRate: 0, accountId: '' }] })}>New bill</PrimaryButton>}
        </>
      }
    >
      <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-[11px] uppercase tracking-wide text-[color:var(--text-muted)] border-b border-[color:var(--border-subtle)]">
              {['Number', 'Vendor', 'Bill date', 'Due', 'Total', 'Paid', 'Status', ''].map((h) => (
                <th key={h} className="px-4 py-2.5">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {(list.data ?? []).map((b) => (
              <tr
                key={String(b._id)}
                id={`bill-${String(b._id)}`}
                className={`border-b border-[color:var(--border-subtle)] last:border-0 ${linked === String(b._id) ? 'outline outline-2 -outline-offset-2 outline-[color:var(--accent)]' : ''}`}
              >
                <td className="px-4 py-2.5 font-mono text-xs">{String(b.number)}</td>
                <td className="px-4 py-2.5">{String((b.vendorAccountId as Row)?.name ?? '—')}</td>
                <td className="px-4 py-2.5">{fmtDate(b.billDate)}</td>
                <td className="px-4 py-2.5">{fmtDate(b.dueDate)}</td>
                <td className="px-4 py-2.5 tabular-nums">
                  {String(b.currency)} {num(b.total)}
                </td>
                <td className="px-4 py-2.5 tabular-nums">{num(b.amountPaid)}{Number(b.amountCredited) > 0 && <span className="block text-[11px] text-[color:var(--text-muted)]">credited {num(b.amountCredited)}</span>}</td>
                <td className="px-4 py-2.5">
                  <StatusPill label={String(b.status).replace('_', ' ')} tone={({ draft: 'amber', pending_approval: 'amber', approved: 'blue', paid: 'green', void: 'slate' } as const)[String(b.status) as 'draft'] ?? 'slate'} />
                  {Array.isArray(b.matchExceptions) && b.matchExceptions.length > 0 && (
                    <span className="block text-[11px] text-amber-600 mt-1" title={(b.matchExceptions as string[]).join('\n')}>
                      Over its PO{b.matchAcceptedAt ? ', accepted' : ''}
                    </span>
                  )}
                </td>
                <td className="px-4 py-2.5 text-right space-x-2 whitespace-nowrap text-xs">
                  {manage && b.status === 'draft' && (
                    <button className="text-[color:var(--accent)]" onClick={() => act(b, { status: 'pending_approval' })}>
                      Send for approval
                    </button>
                  )}
                  {approve && b.status === 'pending_approval' && String(b.createdBy ?? '') !== myId && String(b.submittedBy ?? '') !== myId && (
                    <button className="text-[color:var(--accent)]" onClick={() => approveBill(b)}>
                      Approve
                    </button>
                  )}
                  {(manage || approve) && b.status === 'pending_approval' && (
                    <button className="text-[color:var(--text-muted)]" onClick={() => act(b, { status: 'draft' })}>
                      Back to draft
                    </button>
                  )}
                  {pay && b.status === 'approved' && (
                    <button
                      className="text-emerald-600"
                      onClick={() => {
                        const due = Math.round((Number(b.total) - Number(b.amountPaid || 0) - Number(b.amountCredited || 0)) * 100) / 100;
                        const bank = (banks.data ?? []).find((x) => x.currency === b.currency && x.active !== false);
                        setPaying({ bill: b, amount: String(due), date: new Date().toISOString().slice(0, 10), method: 'bank_transfer', bankAccountId: bank ? String(bank._id) : '', reference: '', fees: '' });
                      }}
                    >
                      Record payment
                    </button>
                  )}
                  {manage && b.status !== 'void' && b.status !== 'paid' && (
                    <button className="text-rose-500" onClick={() => {
                        const reason = prompt('Why is this bill being voided?');
                        if (reason !== null) act(b, { status: 'void', voidReason: reason.trim() });
                      }}>
                      Void
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {list.data?.length === 0 && (
              <tr>
                <td colSpan={8} className="px-4 py-6 text-center text-[color:var(--text-muted)]">
                  No bills.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {paying && (
        <Modal
          title={`Record payment for ${String(paying.bill.number)}`}
          onClose={() => setPaying(null)}
          footer={
            <>
              <GhostButton onClick={() => setPaying(null)}>Cancel</GhostButton>
              <PrimaryButton onClick={recordPayment}>Record payment</PrimaryButton>
            </>
          }
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={`Amount (${String(paying.bill.currency)})`}><TextInput type="number" value={paying.amount} onChange={(e) => setPaying({ ...paying, amount: e.target.value })} /></Field>
            <Field label="Paid on"><TextInput type="date" value={paying.date} onChange={(e) => setPaying({ ...paying, date: e.target.value })} /></Field>
            <Field label="Method">
              <Select value={paying.method} onChange={(e) => setPaying({ ...paying, method: e.target.value })}>
                {Object.entries(PAY_METHODS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </Select>
            </Field>
            <Field label="Paid from">
              <Select value={paying.bankAccountId} onChange={(e) => setPaying({ ...paying, bankAccountId: e.target.value })}>
                <option value="">Default bank account in Books settings</option>
                {(banks.data ?? []).filter((x) => x.currency === paying.bill.currency).map((x) => <option key={String(x._id)} value={String(x._id)}>{String(x.name)} ({String(x.currency)})</option>)}
              </Select>
            </Field>
            <Field label="Reference (cheque or transfer number)"><TextInput value={paying.reference} onChange={(e) => setPaying({ ...paying, reference: e.target.value })} /></Field>
            <Field label="Bank fees"><TextInput type="number" value={paying.fees} onChange={(e) => setPaying({ ...paying, fees: e.target.value })} /></Field>
          </div>
        </Modal>
      )}
      <PayablesExtras canPay={pay} canApprove={approve} canManage={manage} myId={myId} vendors={vendorRows} banks={banks.data ?? []} onChange={list.reload} />
      {bill && (
        <Modal
          wide
          title="New vendor bill"
          onClose={closeBill}
          footer={
            <>
              <GhostButton onClick={closeBill}>Cancel</GhostButton>
              <PrimaryButton onClick={save}>Save draft</PrimaryButton>
            </>
          }
        >
          <div className="rounded-lg border border-dashed border-[color:var(--border)] p-3">
            <label className="flex flex-wrap items-center gap-2 text-sm">
              <span className="font-medium">✨ Read the bill</span>
              <span className="text-[11px] text-[color:var(--text-muted)]">PDF or photo. AI fills in the bill; you check it and save a draft.</span>
              <input type="file" accept="application/pdf,image/jpeg,image/png,image/webp" disabled={reading} onChange={(e) => readBill(e.target.files?.[0])} className="text-xs" />
            </label>
            {reading ? <p className="mt-2 text-xs text-[color:var(--text-muted)]">Reading the bill…</p> : null}
            {read ? (
              <div className="mt-2 space-y-1 text-xs">
                <AiWhy ai={read.ai} label="✨ Filled in from the bill by AI. Fields marked amber need a look." />
                {read.fields.vendorName.value ? (
                  <p>
                    On the bill: <b>{read.fields.vendorName.value}</b>
                    {read.fields.poNumber.value ? `, quotes ${read.fields.poNumber.value}` : ''}. Total {read.fields.currency.value ?? ''} {num(read.fields.total.value)} (tax {num(read.fields.taxTotal.value)}).
                    <CaptureConfidence field={read.fields.total} />
                  </p>
                ) : null}
              </div>
            ) : null}
            {read?.duplicates.length ? (
              <div className="mt-2 rounded-md bg-amber-500/10 p-2 text-xs text-amber-700 dark:text-amber-300">
                <p className="font-medium">This bill may already be entered:</p>
                <ul className="mt-1 list-disc pl-4">
                  {read.duplicates.map((x) => (
                    <li key={x.id}>
                      {x.why}: {x.number}
                      {x.vendorBillRef ? ` (${x.vendorBillRef})` : ''}, {x.currency} {num(x.total)}, {x.billDate} ({x.status})
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Vendor">
              <Select className={lowRing(readOf('vendor', 'vendorAccountId')?.low)} value={String(bill.vendorAccountId)} onChange={(e) => edit({ vendorAccountId: e.target.value })}>
                <option value="">—</option>
                {vendorRows.map((v) => (
                  <option key={String(v._id)} value={String(v._id)}>
                    {String(v.name)}
                  </option>
                ))}
              </Select>
              <CaptureConfidence field={readOf('vendor', 'vendorAccountId')} />
            </Field>
            <Field label="From purchase order (optional)">
              <Select className={lowRing(readOf('purchaseOrder', 'purchaseOrderId')?.low && Boolean(bill.purchaseOrderId))} value={String(bill.purchaseOrderId)} onChange={(e) => edit({ purchaseOrderId: e.target.value, lines: e.target.value && !read ? [] : lines })}>
                <option value="">—</option>
                {poRows.map((p) => (
                  <option key={String(p._id)} value={String(p._id)}>
                    {String(p.poNumber ?? p._id)} · {String((p.vendorAccountId as Row)?.name ?? '')}
                    {(p.billing as Row | undefined) ? ` · ${num((p.billing as Row).remainingTotal)} left to bill` : ''}
                  </option>
                ))}
              </Select>
              {read ? <CaptureConfidence field={readOf('purchaseOrder', 'purchaseOrderId')} /> : null}
              {Boolean(bill.purchaseOrderId) && !lines.length && (
                <p className="text-[11px] text-[color:var(--text-muted)] mt-1">The vendor, currency, lines and tax come from the PO: what is still to bill on it.</p>
              )}
            </Field>
            <Field label="Bill date">
              <TextInput className={lowRing(readOf('billDate', 'billDate')?.low)} type="date" value={String(bill.billDate)} onChange={(e) => edit({ billDate: e.target.value })} />
              <CaptureConfidence field={readOf('billDate', 'billDate')} />
            </Field>
            <Field label="Due date">
              <TextInput type="date" value={String(bill.dueDate)} onChange={(e) => edit({ dueDate: e.target.value })} />
              <CaptureConfidence field={readOf('dueDate', 'dueDate')} />
            </Field>
            <Field label="Vendor's bill number">
              <TextInput className={lowRing(readOf('vendorBillRef', 'vendorBillRef')?.low)} value={String(bill.vendorBillRef)} onChange={(e) => edit({ vendorBillRef: e.target.value })} />
              <CaptureConfidence field={readOf('vendorBillRef', 'vendorBillRef')} />
            </Field>
            <Field label="Currency (blank = default)">
              <TextInput className={lowRing(readOf('currency', 'currency')?.low)} value={String(bill.currency)} maxLength={3} onChange={(e) => edit({ currency: e.target.value.toUpperCase() })} />
              <CaptureConfidence field={readOf('currency', 'currency')} />
            </Field>
          </div>
          {(!bill.purchaseOrderId || lines.length > 0) && (
            <Field label="Lines (description · qty · unit price · tax % · expense account)">
              <div className="space-y-2">
                {lines.map((l, i) => {
                  // Editing a line read with low confidence clears its highlight.
                  const upd = (p: Row) => setBill({ ...bill, lines: lines.map((x, j) => (j === i ? { ...x, ...p, low: false } : x)) });
                  return (
                    <div key={i} className={`grid grid-cols-[1fr_4rem_6rem_4rem_10rem] gap-2 ${lowRing(Boolean(l.low))}`}>
                      <TextInput value={String(l.description)} onChange={(e) => upd({ description: e.target.value })} />
                      <TextInput type="number" value={String(l.quantity)} onChange={(e) => upd({ quantity: e.target.value })} />
                      <TextInput type="number" step="any" value={String(l.unitPrice)} onChange={(e) => upd({ unitPrice: e.target.value })} />
                      <TextInput type="number" step="any" value={String(l.taxRate)} onChange={(e) => upd({ taxRate: e.target.value })} />
                      <AccountSelect accounts={chart.data ?? []} filter={['expense', 'asset']} value={String(l.accountId)} onChange={(v) => upd({ accountId: v })} />
                    </div>
                  );
                })}
                <GhostButton onClick={() => setBill({ ...bill, lines: [...lines, { description: '', quantity: 1, unitPrice: '', taxRate: 0, accountId: '' }] })}>+ Line</GhostButton>
              </div>
            </Field>
          )}
          <Field label="Notes">
            <TextArea rows={2} value={String(bill.notes ?? '')} onChange={(e) => edit({ notes: e.target.value })} />
          </Field>
        </Modal>
      )}
    </SectionPage>
  );
}

// ── Credit notes ────────────────────────────────────────────────────────────
export function CreditNotes() {
  const { token } = useAuth();
  // Download one credit note as a PDF from its row (AUT-446).
  const downloadPdf = async (r: Row) => {
    if (!token) return;
    const res = await billingApi.downloadCreditNotePdf(String(r._id), String(r.number ?? r._id), token);
    if (!res.success) alert(res.message || 'Could not download the credit note');
  };
  return (
    <CrudPage
      title="Credit notes"
      subtitle="Reduce what a customer owes on an invoice (refunds, discounts, corrections)."
      endpoint="/accounts/books/credit-notes"
      managePermissions={[A.creditManage]}
      allowDelete={false}
      createLabel="New credit note"
      columns={[
        { header: 'Number', render: (r) => <span className="font-mono text-xs">{String(r.number)}</span> },
        { header: 'Invoice', render: (r) => String((r.invoiceId as Row)?.number ?? '—') },
        { header: 'Date', render: (r) => fmtDate(r.date) },
        { header: 'Amount', render: (r) => `${String(r.currency ?? '')} ${num(r.amount)}` },
        { header: 'Reason', render: (r) => String(r.reason ?? '') },
        {
          header: 'PDF',
          render: (r) => (
            <button type="button" className="text-xs text-[color:var(--accent)] hover:underline" aria-label={`Download credit note ${String(r.number ?? '')} as PDF`} onClick={(e) => {
              e.stopPropagation();
              void downloadPdf(r);
            }}>
              Download
            </button>
          ),
        },
      ]}
      fields={[
        { key: 'invoiceId', label: 'Invoice', type: 'select', required: true, optionsFrom: { endpoint: '/billing/invoices', label: 'number' } },
        { key: 'amount', label: 'Amount (incl. tax)', type: 'number', required: true },
        { key: 'date', label: 'Date', type: 'date' },
        { key: 'reason', label: 'Reason', type: 'textarea' },
      ]}
    />
  );
}

// ── Banking ─────────────────────────────────────────────────────────────────
export function Banking() {
  const { token, user } = useAuth();
  const manage = canAny(user, A.bankManage);
  const banks = useData<Row[]>('/accounts/books/banks');
  const chart = useData<Row[]>('/accounts/books/chart');
  const [bankId, setBankId] = useState('');
  const bank = (banks.data ?? []).find((b) => b._id === bankId) ?? banks.data?.[0];
  // Each unreconciled line with its suggested matches, confidence and reasons (AUT-117).
  const recon = useData<BankLineSuggestions[]>(bank ? `/accounts/books/banks/${bank._id}/suggestions` : null);
  /** Which suggestion each line would take, and whether it is ticked. Untouched lines take the top one, ticked when it is a high match. */
  const [choice, setChoice] = useState<Record<string, number>>({});
  const [ticked, setTicked] = useState<Record<string, boolean>>({});
  const [accepting, setAccepting] = useState(false);
  const [outcome, setOutcome] = useState('');
  const chosen = (t: BankLineSuggestions) => t.suggestions[choice[t.id] ?? 0];
  const isTicked = (t: BankLineSuggestions) => Boolean(chosen(t)) && (ticked[t.id] ?? chosen(t)?.level === 'high');
  const toAccept = (recon.data ?? []).filter(isTicked);
  const accept = async (lines: BankLineSuggestions[]) => {
    if (!token || !lines.length) return;
    setAccepting(true);
    const r = await financeCaptureApi.accept(lines.map((t) => ({ transactionId: t.id, kind: chosen(t)!.kind, id: chosen(t)!.id })), token);
    setAccepting(false);
    if (!r.success || !r.data) return alert(r.message);
    const failed = r.data.results.filter((x) => !x.ok);
    setOutcome(`${r.data.accepted} reconciled${failed.length ? `. Not done: ${failed.map((x) => `${(recon.data ?? []).find((t) => t.id === x.transactionId)?.description ?? 'a line'} (${x.message})`).join('; ')}` : ''}`);
    setChoice({});
    setTicked({});
    recon.reload();
  };
  const [editBank, setEditBank] = useState<Row | null>(null);
  const [importing, setImporting] = useState(false);
  const [bookAccount, setBookAccount] = useState<Record<string, string>>({});

  const saveBank = async () => {
    if (!token || !editBank) return;
    const body = { name: editBank.name, ledgerAccountId: editBank.ledgerAccountId, currency: editBank.currency, accountNumberLast4: editBank.accountNumberLast4, active: editBank.active !== false };
    const r = editBank._id ? await api.patch(`/accounts/books/banks/${editBank._id}`, body, token) : await api.post('/accounts/books/banks', body, token);
    if (!r.success) return alert(r.message);
    setEditBank(null);
    banks.reload();
  };
  const importCsv = async (file?: File) => {
    if (!token || !file || !bank) return;
    setImporting(true);
    const r = await api.post<Row>(`/accounts/books/banks/${bank._id}/import`, { csv: await file.text() }, token);
    setImporting(false);
    alert(r.success ? `Imported ${r.data?.imported ?? 0}, skipped ${r.data?.duplicates ?? 0} duplicates.` : r.message);
    recon.reload();
  };
  const book = async (t: BankLineSuggestions) => {
    const accountId = bookAccount[t.id];
    if (!token || !accountId) return alert('Choose the account to book against.');
    const r = await api.post(`/accounts/books/bank-transactions/${t.id}/book`, { accountId }, token);
    if (!r.success) alert(r.message);
    recon.reload();
  };
  return (
    <SectionPage
      title="Banking & reconciliation"
      subtitle="Import bank statements (CSV with date, description and amount or debit/credit columns) and match them to the books."
      toolbar={
        manage && (
          <>
            <GhostButton onClick={() => setEditBank({ name: '', ledgerAccountId: '', currency: '' })}>Add bank account</GhostButton>
            {bank && (
              <label className="btn-primary btn-primary-sm px-4 py-2 rounded-lg text-sm cursor-pointer">
                {importing ? 'Importing…' : 'Import statement CSV'}
                <input type="file" accept=".csv,text/csv" className="hidden" onChange={(e) => importCsv(e.target.files?.[0])} />
              </label>
            )}
          </>
        )
      }
    >
      <div className="flex flex-wrap gap-2">
        {(banks.data ?? []).map((b) => (
          <button
            key={String(b._id)}
            onClick={() => setBankId(String(b._id))}
            onDoubleClick={() => manage && setEditBank({ ...b, ledgerAccountId: String((b.ledgerAccountId as Row)?._id ?? b.ledgerAccountId) })}
            className={`rounded-xl border px-3 py-2 text-left text-sm ${bank?._id === b._id ? 'border-[color:var(--accent)] bg-[color:var(--accent)]/10' : 'border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)]'}`}
          >
            <div className="font-medium">{String(b.name)}</div>
            <div className="text-[11px] text-[color:var(--text-muted)]">
              {String(b.currency ?? '')} · {String((b.ledgerAccountId as Row)?.name ?? '')}
            </div>
          </button>
        ))}
        {banks.data?.length === 0 && <p className="text-sm text-[color:var(--text-muted)]">No bank accounts yet.</p>}
      </div>
      {bank && (
        <Panel
          title={`Unreconciled · ${(recon.data ?? []).length}`}
          right={
            manage && (
              <PrimaryButton disabled={accepting || !toAccept.length} onClick={() => accept(toAccept)}>
                {accepting ? 'Accepting…' : `Accept ${toAccept.length} selected`}
              </PrimaryButton>
            )
          }
        >
          <p className="text-xs text-[color:var(--text-muted)]">
            Suggested matches say why they fit. Nothing is recorded until you accept: an invoice or bill match records the payment, posts it to this bank on the day of the bank line, and reconciles it.
          </p>
          {outcome ? <p className="rounded-md bg-[color:var(--bg-muted)] px-3 py-2 text-xs">{outcome}</p> : null}
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-[11px] uppercase text-[color:var(--text-muted)]">
                <th className="w-6" />
                <th className="py-1.5">Date</th>
                <th>Description</th>
                <th className="text-right">Amount</th>
                <th className="pl-3">Suggested match</th>
              </tr>
            </thead>
            <tbody>
              {(recon.data ?? []).map((t) => (
                <tr key={t.id} className="border-b border-[color:var(--border-subtle)] align-top">
                  <td className="py-2">
                    {manage && t.suggestions.length > 0 && <input type="checkbox" aria-label="Accept this match" checked={isTicked(t)} onChange={(e) => setTicked({ ...ticked, [t.id]: e.target.checked })} />}
                  </td>
                  <td className="py-2 whitespace-nowrap">{fmtDate(t.date)}</td>
                  <td className="py-2">
                    {t.description}
                    {t.reference ? <span className="block text-[11px] text-[color:var(--text-muted)]">{t.reference}</span> : null}
                  </td>
                  <td className={`py-2 text-right tabular-nums ${t.amount < 0 ? 'text-rose-500' : 'text-emerald-600'}`}>{num(t.amount)}</td>
                  <td className="py-2 pl-3 space-y-1.5">
                    {t.suggestions.map((sg, i) => (
                      <label key={`${sg.kind}:${sg.id}`} className="flex cursor-pointer items-start gap-2 text-xs">
                        <input type="radio" name={`m-${t.id}`} disabled={!manage} checked={(choice[t.id] ?? 0) === i} onChange={() => setChoice({ ...choice, [t.id]: i })} className="mt-0.5" />
                        <span>
                          <span className="font-medium">{sg.label}</span>{' '}
                          <StatusPill label={`${sg.confidence}% · ${sg.level}`} tone={({ high: 'green', medium: 'amber', low: 'slate' } as const)[sg.level]} />
                          <span className="block text-[color:var(--text-muted)]">{sg.reasons.join(' · ')}</span>
                        </span>
                      </label>
                    ))}
                    {t.unreconciledReason && <p className="text-xs text-amber-500">Opened again: {t.unreconciledReason}</p>}
                    {t.suggestions.length === 0 && <p className="text-xs text-[color:var(--text-muted)]">No likely match. Book it against an account (fees, interest).</p>}
                    {manage && (
                      <div className="flex gap-1">
                        {chosen(t) && (
                          <GhostButton disabled={accepting} onClick={() => accept([t])}>
                            Accept
                          </GhostButton>
                        )}
                        <AccountSelect accounts={chart.data ?? []} value={bookAccount[t.id] ?? ''} onChange={(v) => setBookAccount({ ...bookAccount, [t.id]: v })} />
                        <GhostButton onClick={() => book(t)}>Book</GhostButton>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
              {recon.data?.length === 0 && (
                <tr>
                  <td colSpan={5} className="py-5 text-center text-[color:var(--text-muted)]">
                    All imported transactions are reconciled.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </Panel>
      )}
      {editBank && (
        <Modal
          title={editBank._id ? 'Edit bank account' : 'Add bank account'}
          onClose={() => setEditBank(null)}
          footer={
            <>
              <GhostButton onClick={() => setEditBank(null)}>Cancel</GhostButton>
              <PrimaryButton onClick={saveBank}>Save</PrimaryButton>
            </>
          }
        >
          <Field label="Name">
            <TextInput value={String(editBank.name ?? '')} onChange={(e) => setEditBank({ ...editBank, name: e.target.value })} />
          </Field>
          <Field label="Ledger account (asset)">
            <AccountSelect accounts={chart.data ?? []} filter={['asset']} value={String(editBank.ledgerAccountId ?? '')} onChange={(v) => setEditBank({ ...editBank, ledgerAccountId: v })} />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Currency">
              <TextInput value={String(editBank.currency ?? '')} maxLength={3} onChange={(e) => setEditBank({ ...editBank, currency: e.target.value.toUpperCase() })} />
            </Field>
            <Field label="Account number (last digits)">
              <TextInput value={String(editBank.accountNumberLast4 ?? '')} maxLength={4} onChange={(e) => setEditBank({ ...editBank, accountNumberLast4: e.target.value })} />
            </Field>
          </div>
        </Modal>
      )}
    </SectionPage>
  );
}
