import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../../contexts/useAuth';
import { canAny } from '../../utils/moduleAccess';
import {
  billingApi,
  crmApi,
  projectsApi,
  type BillingInvoice,
  type BillingSubscription,
  type BillingTaxRule,
  type StandardTaxOffer,
  type CrmAccount,
  type InvoiceListFilters,
  type ProjectSummary,
} from '../../lib/api';
import { ReceivablesAgeingReport } from './ReceivablesAgeingReport';
import { InvoiceNumbering } from './InvoiceNumbering';
import { InvoiceTemplateSettings } from './InvoiceTemplateSettings';
import { PaymentReminderSettings } from './PaymentReminderSettings';
import { InvoicingSettings } from './InvoicingSettings';
import { PaymentAccountSettings } from './PaymentAccountSettings';
import { SubscriptionChange } from './SubscriptionChange';
import HsnSacInput from '../../components/billing/HsnSacInput';

const filterCls = 'rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-3 py-2 text-sm';

const money = (n: number, currency = 'USD') =>
  new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: 0 }).format(n || 0);

function accountLabel(accountId: BillingSubscription['accountId'] | BillingInvoice['accountId']): string {
  if (accountId && typeof accountId === 'object') return accountId.name;
  return String(accountId ?? '—');
}

function useAccounts(token: string | null) {
  const [accounts, setAccounts] = useState<CrmAccount[]>([]);
  useEffect(() => {
    if (!token) return;
    crmApi.listAccounts(token).then((res) => {
      if (!res.success || !res.data) return;
      const raw = res.data as CrmAccount[] | { data: CrmAccount[] };
      setAccounts(Array.isArray(raw) ? raw : raw.data ?? []);
    });
  }, [token]);
  return accounts;
}

export function BillingSubscriptions() {
  const { token, user } = useAuth();
  const canManage = canAny(user, 'taskflow.billing.subscription.manage');
  const accounts = useAccounts(token);
  const [rows, setRows] = useState<BillingSubscription[]>([]);
  const [modal, setModal] = useState(false);
  const [form, setForm] = useState({
    accountId: '',
    name: '',
    planCode: '',
    status: 'active',
    billingCycle: 'monthly',
    seats: 1,
    unitPrice: 0,
    amount: 0,
    startDate: new Date().toISOString().slice(0, 10),
    nextBillingDate: new Date().toISOString().slice(0, 10),
    autoRenew: true,
    notes: '',
    taxRuleId: '',
    billingTiming: 'advance' as 'advance' | 'arrears',
    usageProjectIds: [] as string[],
    hourlyRate: '',
    includedHours: '',
    ticketRate: '',
    includedTickets: '',
  });
  const [taxRules, setTaxRules] = useState<BillingTaxRule[]>([]);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [changing, setChanging] = useState<BillingSubscription | null>(null);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    if (!token || !modal) return;
    projectsApi.listAllSummary(token).then((res) => {
      if (res.success && res.data) setProjects(res.data.data ?? []);
    });
  }, [token, modal]);

  useEffect(() => {
    if (!token) return;
    billingApi.listTax(token).then((res) => {
      if (res.success && res.data) setTaxRules((res.data as BillingTaxRule[]).filter((r) => r.enabled));
    });
  }, [token]);

  const load = () => {
    if (!token) return;
    billingApi.listSubscriptions(token).then((res) => {
      if (res.success && res.data) setRows(res.data as BillingSubscription[]);
    });
  };

  useEffect(() => {
    load();
  }, [token]);

  async function create(e: FormEvent) {
    e.preventDefault();
    if (!token || !form.accountId || !form.name.trim()) return;
    const seats = Number(form.seats) || 1;
    const unitPrice = Number(form.unitPrice) || 0;
    const { usageProjectIds, hourlyRate, includedHours, ticketRate, includedTickets, ...rest } = form;
    const num = (v: string) => (v.trim() === '' ? undefined : Number(v));
    // Usage over what is included is billed for the period just ended (AUT-152).
    const usage = {
      projectIds: usageProjectIds.length ? usageProjectIds : undefined,
      hourlyRate: num(hourlyRate),
      includedHours: num(includedHours),
      ticketRate: num(ticketRate),
      includedTickets: num(includedTickets),
    };
    const res = await billingApi.createSubscription(
      {
        ...rest,
        seats,
        unitPrice,
        amount: form.amount || seats * unitPrice,
        name: form.name.trim(),
        taxRuleId: form.taxRuleId || undefined,
        // In arrears the first bill comes after the first period, so the server sets it.
        nextBillingDate: form.billingTiming === 'arrears' ? undefined : form.nextBillingDate,
        usage: Object.values(usage).some((v) => v !== undefined) ? usage : undefined,
      },
      token
    );
    if (!res.success) {
      alert((res as { message?: string }).message ?? 'Could not create the subscription');
      return;
    }
    setModal(false);
    load();
  }

  async function setStatus(id: string, status: string) {
    if (!token || !canManage) return;
    await billingApi.updateSubscription(id, { status }, token);
    load();
  }

  async function invoiceNow(id: string) {
    if (!token || !canManage) return;
    await billingApi.invoiceSubscription(id, token);
    load();
  }

  async function remove(id: string) {
    if (!token || !canManage) return;
    if (!confirm('Delete this subscription? If it already has invoices it is cancelled instead.')) return;
    const res = await billingApi.deleteSubscription(id, token);
    const data = (res as { data?: { cancelled?: boolean; message?: string } }).data;
    if (!res.success) alert((res as { message?: string }).message ?? 'Delete failed');
    else if (data?.cancelled) alert(data.message ?? 'Cancelled instead of deleted');
    load();
  }

  return (
    <div className="p-8 animate-fade-in w-full px-4 sm:px-6 lg:px-8 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Link to="/billing" className="text-xs text-[color:var(--accent)] hover:underline">
            ← Dashboard
          </Link>
          <h1 className="text-xl font-semibold mt-1">Subscriptions</h1>
          <p className="text-[13px] text-[color:var(--text-muted)]">Recurring plans, seats, and billing cycles.</p>
        </div>
        {canManage && (
          <button
            type="button"
            className="btn-primary px-4 py-2 rounded-lg text-sm"
            disabled={accounts.length === 0}
            onClick={() => {
              setForm((f) => ({ ...f, accountId: accounts[0]?._id ?? '', name: '' }));
              setModal(true);
            }}
          >
            Add subscription
          </button>
        )}
      </div>

      {canManage && <InvoicingSettings token={token} />}
      {notice && <p className="text-sm text-[color:var(--text-muted)]">{notice}</p>}
      {changing && token && (
        <SubscriptionChange
          sub={changing}
          token={token}
          onClose={() => setChanging(null)}
          onDone={(msg) => {
            setChanging(null);
            setNotice(msg);
            load();
          }}
        />
      )}

      <div className="rounded-xl border border-[color:var(--border-subtle)] overflow-hidden">
        <table className="w-full text-sm">
          <thead className="bg-[color:var(--bg-elevated)] text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">
            <tr>
              <th className="text-left px-4 py-3 font-medium">Name</th>
              <th className="text-left px-4 py-3 font-medium">Account</th>
              <th className="text-left px-4 py-3 font-medium">Cycle</th>
              <th className="text-right px-4 py-3 font-medium">Amount</th>
              <th className="text-left px-4 py-3 font-medium">Next bill</th>
              <th className="text-left px-4 py-3 font-medium">Status</th>
              <th className="text-right px-4 py-3 font-medium">Actions</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => (
              <tr key={s._id} className="border-t border-[color:var(--border-subtle)]">
                <td className="px-4 py-3">
                  <p className="font-medium">{s.name}</p>
                  <p className="text-[11px] text-[color:var(--text-muted)]">
                    {s.planCode ? `${s.planCode} · ` : ''}
                    {s.seats} seat{s.seats === 1 ? '' : 's'}
                    {s.billingTiming === 'arrears' ? ' · in arrears' : ''}
                    {s.usage ? ' · plus usage' : ''}
                  </p>
                  {(s.pendingAdjustments ?? []).filter((a) => !a.invoiceId).length > 0 && (
                    <p className="text-[11px] text-amber-600 dark:text-amber-400">
                      Next invoice adds {money((s.pendingAdjustments ?? []).filter((a) => !a.invoiceId).reduce((t, a) => t + a.amount, 0), s.currency)} from changes
                    </p>
                  )}
                </td>
                <td className="px-4 py-3 text-[color:var(--text-muted)]">{accountLabel(s.accountId)}</td>
                <td className="px-4 py-3 capitalize">{s.billingCycle}</td>
                <td className="px-4 py-3 text-right tabular-nums">{money(s.amount, s.currency)}</td>
                <td className="px-4 py-3 text-[color:var(--text-muted)]">
                  {s.nextBillingDate ? new Date(s.nextBillingDate).toLocaleDateString() : '—'}
                </td>
                <td className="px-4 py-3 capitalize">{s.status}</td>
                <td className="px-4 py-3 text-right space-x-2">
                  {canManage && s.status === 'active' && (
                    <button type="button" className="text-xs text-[color:var(--accent)] hover:underline" onClick={() => invoiceNow(s._id)}>
                      Invoice
                    </button>
                  )}
                  {canManage && s.status !== 'cancelled' && (
                    <button type="button" className="text-xs text-[color:var(--accent)] hover:underline" onClick={() => setChanging(s)}>
                      Change
                    </button>
                  )}
                  {canManage && s.status === 'active' && (
                    <button type="button" className="text-xs text-amber-600 dark:text-amber-400 hover:underline" onClick={() => setStatus(s._id, 'paused')}>
                      Pause
                    </button>
                  )}
                  {canManage && s.status === 'paused' && (
                    <button type="button" className="text-xs text-emerald-600 dark:text-emerald-400 hover:underline" onClick={() => setStatus(s._id, 'active')}>
                      Resume
                    </button>
                  )}
                  {canManage && (
                    <button type="button" className="text-xs text-red-400 hover:underline" onClick={() => remove(s._id)}>
                      Delete
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <td colSpan={7} className="px-4 py-10 text-center text-[color:var(--text-muted)]">
                  No subscriptions yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {modal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <form onSubmit={create} className="w-full max-w-lg rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-6 space-y-3">
            <h2 className="text-lg font-semibold">New subscription</h2>
            <label className="block text-xs text-[color:var(--text-muted)]">
              Account
              <select
                className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
                value={form.accountId}
                onChange={(e) => setForm((f) => ({ ...f, accountId: e.target.value }))}
                required
              >
                {accounts.map((a) => (
                  <option key={a._id} value={a._id}>
                    {a.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="block text-xs text-[color:var(--text-muted)]">
              Name
              <input
                className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
                value={form.name}
                onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                required
              />
            </label>
            <div className="grid grid-cols-2 gap-3">
              <label className="block text-xs text-[color:var(--text-muted)]">
                Plan code
                <input
                  className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
                  value={form.planCode}
                  onChange={(e) => setForm((f) => ({ ...f, planCode: e.target.value }))}
                />
              </label>
              <label className="block text-xs text-[color:var(--text-muted)]">
                Cycle
                <select
                  className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
                  value={form.billingCycle}
                  onChange={(e) => setForm((f) => ({ ...f, billingCycle: e.target.value }))}
                >
                  <option value="monthly">Monthly</option>
                  <option value="quarterly">Quarterly</option>
                  <option value="annual">Annual</option>
                </select>
              </label>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <label className="block text-xs text-[color:var(--text-muted)]">
                Seats
                <input
                  type="number"
                  min={1}
                  className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
                  value={form.seats}
                  onChange={(e) => setForm((f) => ({ ...f, seats: Number(e.target.value) }))}
                />
              </label>
              <label className="block text-xs text-[color:var(--text-muted)]">
                Unit price
                <input
                  type="number"
                  min={0}
                  className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
                  value={form.unitPrice}
                  onChange={(e) => setForm((f) => ({ ...f, unitPrice: Number(e.target.value) }))}
                />
              </label>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <label className="block text-xs text-[color:var(--text-muted)]">
                Start
                <input
                  type="date"
                  className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
                  value={form.startDate}
                  onChange={(e) => setForm((f) => ({ ...f, startDate: e.target.value }))}
                  required
                />
              </label>
              <label className="block text-xs text-[color:var(--text-muted)]">
                Next billing
                <input
                  type="date"
                  className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
                  value={form.nextBillingDate}
                  onChange={(e) => setForm((f) => ({ ...f, nextBillingDate: e.target.value }))}
                />
              </label>
            </div>
            <label className="block text-xs text-[color:var(--text-muted)]">
              Bill
              <select
                className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
                value={form.billingTiming}
                onChange={(e) => setForm((f) => ({ ...f, billingTiming: e.target.value as 'advance' | 'arrears' }))}
              >
                <option value="advance">In advance, for the period ahead</option>
                <option value="arrears">In arrears, for the period just ended</option>
              </select>
            </label>
            <details className="rounded-lg border border-[color:var(--border-subtle)] px-3 py-2 text-xs text-[color:var(--text-muted)]">
              <summary className="cursor-pointer">Usage on top of the plan (optional)</summary>
              <p className="mt-2">Hours and tickets over what is included are added to each invoice, for the period just ended.</p>
              <label className="mt-2 block">
                Time logged on projects
                <select
                  multiple
                  className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm h-24"
                  value={form.usageProjectIds}
                  onChange={(e) => setForm((f) => ({ ...f, usageProjectIds: Array.from(e.target.selectedOptions).map((o) => o.value) }))}
                >
                  {projects.map((p) => (
                    <option key={p._id} value={p._id}>
                      {p.key} · {p.name}
                    </option>
                  ))}
                </select>
              </label>
              <div className="mt-2 grid grid-cols-2 gap-3">
                {(
                  [
                    ['includedHours', 'Hours included'],
                    ['hourlyRate', 'Price per extra hour'],
                    ['includedTickets', 'Tickets included'],
                    ['ticketRate', 'Price per extra ticket'],
                  ] as const
                ).map(([key, label]) => (
                  <label key={key} className="block">
                    {label}
                    <input
                      type="number"
                      min={0}
                      step="0.01"
                      className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
                      value={form[key]}
                      onChange={(e) => setForm((f) => ({ ...f, [key]: e.target.value }))}
                    />
                  </label>
                ))}
              </div>
            </details>
            <label className="block text-xs text-[color:var(--text-muted)]">
              Tax rule
              <select
                className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
                value={form.taxRuleId}
                onChange={(e) => setForm((f) => ({ ...f, taxRuleId: e.target.value }))}
              >
                <option value="">The account's tax rule, else the workspace default</option>
                {taxRules.map((r) => (
                  <option key={r._id} value={r._id}>
                    {r.name} ({r.rate}%{r.inclusive ? ', price includes tax' : ''})
                  </option>
                ))}
              </select>
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" className="px-3 py-2 text-sm rounded-lg border border-[color:var(--border-subtle)]" onClick={() => setModal(false)}>
                Cancel
              </button>
              <button type="submit" className="btn-primary px-4 py-2 rounded-lg text-sm">
                Create
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

export function BillingInvoices() {
  const { token, user } = useAuth();
  const canCreate = canAny(user, 'taskflow.billing.invoice.create', 'taskflow.billing.invoice.manage');
  const canManage = canAny(user, 'taskflow.billing.invoice.manage');
  const accounts = useAccounts(token);
  const [rows, setRows] = useState<BillingInvoice[]>([]);
  // Paged and filtered on the server (AUT-156).
  const [filters, setFilters] = useState<InvoiceListFilters>({});
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [paging, setPaging] = useState({ total: 0, totalPages: 1 });
  const [showAgeing, setShowAgeing] = useState(false);
  const [exportMsg, setExportMsg] = useState('');
  const [payFor, setPayFor] = useState<BillingInvoice | null>(null);
  const [payAmount, setPayAmount] = useState(0);
  const setFilter = (patch: Partial<InvoiceListFilters>) => {
    setFilters((f) => ({ ...f, ...patch }));
    setPage(1);
  };

  const load = () => {
    if (!token) return;
    billingApi.listInvoices(token, { ...filters, page, limit: 50 }).then((res) => {
      if (res.success && res.data) {
        setRows(res.data.data);
        setPaging({ total: res.data.total, totalPages: res.data.totalPages });
      }
    });
  };

  useEffect(() => {
    load();
  }, [token, filters, page]);

  // Search waits until typing stops.
  useEffect(() => {
    const q = search.trim() || undefined;
    if (q === filters.q) return;
    const t = setTimeout(() => setFilter({ q }), 300);
    return () => clearTimeout(t);
  }, [search]);

  async function exportAs(format: 'csv' | 'xlsx') {
    if (!token) return;
    setExportMsg('');
    const res = await billingApi.exportInvoices(token, filters, format);
    if (!res.success) setExportMsg(res.message ?? 'Could not export');
  }

  async function setStatus(id: string, status: string) {
    if (!token || !canManage) return;
    // Paid is set by recording the payment, never by hand (AUT-145).
    const res = await billingApi.updateInvoice(id, { status }, token);
    // E.g. an automatic invoice whose tax still has to be chosen (AUT-149), or one waiting for approval.
    if (!res.success) alert((res as { message?: string }).message ?? 'Could not change the invoice');
    load();
  }

  function openPayment(inv: BillingInvoice) {
    setPayFor(inv);
    setPayAmount(Math.round((inv.total - (inv.amountPaid ?? 0) - (inv.amountCredited ?? 0)) * 100) / 100);
  }

  async function recordPayment(e: FormEvent) {
    e.preventDefault();
    if (!token || !payFor) return;
    // More than the balance is kept as the customer's credit (AUT-150).
    const res = await billingApi.recordPayment(payFor._id, { amount: payAmount }, token);
    if (!res.success) alert((res as { message?: string }).message ?? 'Could not record the payment');
    setPayFor(null);
    load();
  }

  async function remove(id: string) {
    if (!token || !canManage) return;
    if (!confirm('Delete this draft invoice?')) return;
    const res = await billingApi.deleteInvoice(id, token);
    if (!res.success) alert((res as { message?: string }).message ?? 'Delete failed');
    load();
  }

  return (
    <div className="p-8 animate-fade-in w-full px-4 sm:px-6 lg:px-8 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Link to="/billing" className="text-xs text-[color:var(--accent)] hover:underline">
            ← Dashboard
          </Link>
          <h1 className="text-xl font-semibold mt-1">Invoices</h1>
          <p className="text-[13px] text-[color:var(--text-muted)]">Draft, send, and track customer invoices.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" className="rounded-lg border border-[color:var(--border-subtle)] px-3 py-2 text-sm" onClick={() => void exportAs('csv')}>
            Export CSV
          </button>
          <button type="button" className="rounded-lg border border-[color:var(--border-subtle)] px-3 py-2 text-sm" onClick={() => void exportAs('xlsx')}>
            Export Excel
          </button>
          <button type="button" className="rounded-lg border border-[color:var(--border-subtle)] px-3 py-2 text-sm" onClick={() => setShowAgeing((v) => !v)}>
            {showAgeing ? 'Hide ageing' : 'Receivables ageing'}
          </button>
          {canCreate && (
            <Link
              to="/billing/invoices/new"
              className={`btn-primary px-4 py-2 rounded-lg text-sm inline-flex items-center ${accounts.length === 0 ? 'pointer-events-none opacity-50' : ''}`}
            >
              New invoice
            </Link>
          )}
        </div>
      </div>

      {canManage && <InvoiceNumbering token={token} />}
      {canManage && <InvoiceTemplateSettings token={token} />}
      {canManage && <PaymentReminderSettings token={token} />}
      {canManage && <InvoicingSettings token={token} />}
      {(canManage || canAny(user, 'taskflow.billing.payments.manage')) && <PaymentAccountSettings token={token} />}

      {showAgeing && <ReceivablesAgeingReport token={token} />}

      <div className="flex flex-wrap items-end gap-2 text-sm" aria-label="Invoice filters">
        <input className={filterCls} placeholder="Search number or PO" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search number or PO" />
        <select className={filterCls} aria-label="Status" value={filters.overdue ? 'past_due' : filters.status ?? ''} onChange={(e) => setFilter(e.target.value === 'past_due' ? { status: undefined, overdue: true } : { status: e.target.value || undefined, overdue: undefined })}>
          <option value="">All statuses</option>
          <option value="draft">Draft</option>
          <option value="sent">Sent</option>
          <option value="paid">Paid</option>
          <option value="overdue">Overdue</option>
          <option value="past_due">Past due and unpaid</option>
          <option value="void">Void</option>
        </select>
        <select className={filterCls} aria-label="Account" value={filters.accountId ?? ''} onChange={(e) => setFilter({ accountId: e.target.value || undefined })}>
          <option value="">All accounts</option>
          {accounts.map((a) => (
            <option key={a._id} value={a._id}>
              {a.name}
            </option>
          ))}
        </select>
        <input className={`${filterCls} w-20`} placeholder="Currency" maxLength={3} aria-label="Currency" value={filters.currency ?? ''} onChange={(e) => setFilter({ currency: e.target.value.toUpperCase() || undefined })} />
        <label className="text-[11px] text-[color:var(--text-muted)]">
          Issued from
          <input type="date" className={`${filterCls} block`} value={filters.issueFrom ?? ''} onChange={(e) => setFilter({ issueFrom: e.target.value || undefined })} />
        </label>
        <label className="text-[11px] text-[color:var(--text-muted)]">
          to
          <input type="date" className={`${filterCls} block`} value={filters.issueTo ?? ''} onChange={(e) => setFilter({ issueTo: e.target.value || undefined })} />
        </label>
        <label className="text-[11px] text-[color:var(--text-muted)]">
          Due from
          <input type="date" className={`${filterCls} block`} value={filters.dueFrom ?? ''} onChange={(e) => setFilter({ dueFrom: e.target.value || undefined })} />
        </label>
        <label className="text-[11px] text-[color:var(--text-muted)]">
          to
          <input type="date" className={`${filterCls} block`} value={filters.dueTo ?? ''} onChange={(e) => setFilter({ dueTo: e.target.value || undefined })} />
        </label>
        {exportMsg && <p className="w-full text-[12px] text-red-600">{exportMsg}</p>}
      </div>

      <div className="rounded-xl border border-[color:var(--border-subtle)] overflow-hidden">
        <table className="w-full text-sm">
          <thead className="bg-[color:var(--bg-elevated)] text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">
            <tr>
              <th className="text-left px-4 py-3 font-medium">Number</th>
              <th className="text-left px-4 py-3 font-medium">Account</th>
              <th className="text-left px-4 py-3 font-medium">Issued</th>
              <th className="text-left px-4 py-3 font-medium">Due</th>
              <th className="text-right px-4 py-3 font-medium">Total</th>
              <th className="text-left px-4 py-3 font-medium">Status</th>
              <th className="text-right px-4 py-3 font-medium">Actions</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((inv) => (
              <tr key={inv._id} className="border-t border-[color:var(--border-subtle)]">
                <td className="px-4 py-3 font-medium">
                  <Link to={`/billing/invoices/${inv._id}`} className="text-[color:var(--accent)] hover:underline">
                    {inv.number}
                  </Link>
                </td>
                <td className="px-4 py-3 text-[color:var(--text-muted)]">
                  {typeof inv.accountId === 'object' && inv.accountId?._id ? (
                    <Link to={`/crm/accounts/${inv.accountId._id}`} className="text-[color:var(--accent)] hover:underline">
                      {accountLabel(inv.accountId)}
                    </Link>
                  ) : (
                    accountLabel(inv.accountId)
                  )}
                  {inv.projectId && (
                    <p className="text-[11px]">
                      <Link to={`/projects/${inv.projectId}/dashboard`} className="text-[color:var(--accent)] hover:underline">
                        Project
                      </Link>
                    </p>
                  )}
                  {inv.postedToAccounts && (
                    <p className="text-[11px] text-emerald-500">Posted to accounts</p>
                  )}
                </td>
                <td className="px-4 py-3">{new Date(inv.issueDate).toLocaleDateString()}</td>
                <td className="px-4 py-3 text-[color:var(--text-muted)]">
                  {inv.dueDate ? new Date(inv.dueDate).toLocaleDateString() : '—'}
                </td>
                <td className="px-4 py-3 text-right tabular-nums">
                  {money(inv.total, inv.currency)}
                  {inv.taxTotal > 0 && (
                    <span className="block text-[11px] text-[color:var(--text-muted)]">tax {money(inv.taxTotal, inv.currency)}</span>
                  )}
                  {(inv.amountPaid ?? 0) > 0 && inv.status !== 'paid' && (
                    <span className="block text-[11px] text-emerald-600 dark:text-emerald-400">
                      paid {money(inv.amountPaid, inv.currency)} · bal {money(inv.total - (inv.amountPaid ?? 0), inv.currency)}
                    </span>
                  )}
                </td>
                <td className="px-4 py-3 capitalize">{inv.status}</td>
                <td className="px-4 py-3 text-right space-x-2">
                  <button
                    type="button"
                    className="text-xs text-[color:var(--text-muted)] hover:underline"
                    onClick={() => token && void billingApi.downloadInvoicePdf(inv._id, inv.number, token).then((r) => !r.success && alert(r.message ?? 'Could not make the PDF'))}
                  >
                    PDF
                  </button>
                  {canManage && inv.status === 'draft' && (
                    <Link to={`/billing/invoices/${inv._id}/edit`} className="text-xs text-[color:var(--accent)] hover:underline">
                      Edit
                    </Link>
                  )}
                  {canManage && inv.status === 'draft' && (
                    <button type="button" className="text-xs text-[color:var(--accent)] hover:underline" onClick={() => setStatus(inv._id, 'sent')}>
                      Send
                    </button>
                  )}
                  {canManage && inv.status !== 'draft' && inv.status !== 'paid' && inv.status !== 'void' && (
                    <button type="button" className="text-xs text-emerald-600 dark:text-emerald-400 hover:underline" onClick={() => openPayment(inv)}>
                      Record payment
                    </button>
                  )}
                  {canManage && inv.status === 'draft' && (
                    <button type="button" className="text-xs text-red-400 hover:underline" onClick={() => remove(inv._id)}>
                      Delete
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <td colSpan={7} className="px-4 py-10 text-center text-[color:var(--text-muted)]">
                  {Object.values(filters).some(Boolean) ? 'No invoices match these filters.' : 'No invoices yet.'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {paging.total > 0 && (
        <div className="flex items-center justify-between text-sm text-[color:var(--text-muted)]">
          <span>
            {paging.total} invoice{paging.total === 1 ? '' : 's'}
            {paging.totalPages > 1 ? ` · page ${page} of ${paging.totalPages}` : ''}
          </span>
          {paging.totalPages > 1 && (
            <div className="flex gap-2">
              <button type="button" disabled={page <= 1} className="rounded-lg border border-[color:var(--border-subtle)] px-3 py-1 disabled:opacity-40" onClick={() => setPage((p) => p - 1)}>
                Previous
              </button>
              <button type="button" disabled={page >= paging.totalPages} className="rounded-lg border border-[color:var(--border-subtle)] px-3 py-1 disabled:opacity-40" onClick={() => setPage((p) => p + 1)}>
                Next
              </button>
            </div>
          )}
        </div>
      )}

      {payFor && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <form onSubmit={recordPayment} className="w-full max-w-sm rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-6 space-y-3">
            <h2 className="text-lg font-semibold">Record payment</h2>
            <p className="text-[13px] text-[color:var(--text-muted)]">
              {payFor.number} · total {money(payFor.total, payFor.currency)} · already paid {money(payFor.amountPaid ?? 0, payFor.currency)}
            </p>
            <label className="block text-xs text-[color:var(--text-muted)]">
              Amount received
              <input
                type="number"
                min={0}
                step="0.01"
                max={payFor.total - (payFor.amountPaid ?? 0)}
                className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
                value={payAmount}
                onChange={(e) => setPayAmount(Number(e.target.value))}
                autoFocus
              />
            </label>
            <p className="text-[11px] text-[color:var(--text-muted)]">
              Outstanding balance: {money(payFor.total - (payFor.amountPaid ?? 0), payFor.currency)}. Paying the full balance marks the invoice paid.
            </p>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" className="px-3 py-2 text-sm rounded-lg border border-[color:var(--border-subtle)]" onClick={() => setPayFor(null)}>
                Cancel
              </button>
              <button type="submit" className="btn-primary px-4 py-2 rounded-lg text-sm" disabled={payAmount <= 0}>
                Record payment
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

type TimeRow = {
  projectId: string;
  projectName: string;
  projectKey: string;
  accountId?: string;
  hours: number;
  estimatedValue: number | null;
  rate: number | null;
  rateSource: 'contract' | 'quote' | 'default' | null;
  rateMissing: boolean;
  workLogIds?: string[];
};
const RATE_SOURCE: Record<string, string> = { contract: 'contract', quote: 'accepted quote', default: 'default rate' };

export function BillingTimeToInvoice() {
  const { token, user } = useAuth();
  const navigate = useNavigate();
  const canManage = canAny(
    user,
    'taskflow.billing.time_to_invoice.manage',
    'taskflow.billing.invoice.create',
    'taskflow.billing.invoice.manage'
  );
  const canSetDefault = canAny(user, 'taskflow.billing.time_to_invoice.manage', 'taskflow.billing.invoice.manage');
  const accounts = useAccounts(token);
  const [summary, setSummary] = useState<{
    from: string;
    to: string;
    totalHours: number;
    estimatedValue: number;
    defaultRate: number | null;
    projectsWithoutRate: number;
    hoursWithoutRate: number;
    projects: TimeRow[];
  } | null>(null);
  const [message, setMessage] = useState('');
  const [defaultRate, setDefaultRate] = useState('');
  const [rateError, setRateError] = useState('');

  const load = () => {
    if (!token) return;
    billingApi.timeToInvoice(token).then((res) => {
      if (!res.success || !res.data) return;
      const data = res.data as NonNullable<typeof summary>;
      setSummary(data);
      setDefaultRate(data.defaultRate != null ? String(data.defaultRate) : '');
    });
  };

  useEffect(() => {
    load();
  }, [token]);

  async function saveDefaultRate(e: FormEvent) {
    e.preventDefault();
    if (!token) return;
    setRateError('');
    const res = await billingApi.saveSettings({ defaultHourlyRate: defaultRate.trim() === '' ? null : Number(defaultRate) }, token);
    if (!res.success) return setRateError(res.message ?? 'Could not save the default rate');
    load();
  }

  function invoiceProject(row: TimeRow) {
    if (!canManage || row.rate == null) return;
    let accountId = row.accountId;
    if (!accountId) {
      accountId = accounts[0]?._id;
      if (!accountId) {
        setMessage('Link the project to a CRM account, or create an account first.');
        return;
      }
    }
    const params = new URLSearchParams({
      projectId: row.projectId,
      accountId,
      hours: String(row.hours),
      rate: String(row.rate),
    });
    if (summary?.from) params.set('from', summary.from);
    if (summary?.to) params.set('to', summary.to);
    if (row.workLogIds?.length) params.set('workLogIds', row.workLogIds.join(','));
    navigate(`/billing/invoices/new?${params.toString()}`);
  }

  return (
    <div className="p-8 animate-fade-in w-full px-4 sm:px-6 lg:px-8 space-y-4">
      <div>
        <Link to="/billing" className="text-xs text-[color:var(--accent)] hover:underline">
          ← Dashboard
        </Link>
        <h1 className="text-xl font-semibold mt-1">Time to invoice</h1>
        <p className="text-[13px] text-[color:var(--text-muted)]">
          Convert logged project time (last 30 days) into draft invoice lines. Each project is billed at its contract rate, else its accepted quote's hourly rate, else the default rate below.
        </p>
      </div>

      {summary && (
        <div className="grid gap-4 sm:grid-cols-3">
          <div className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4">
            <p className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">Unbilled hours</p>
            <p className="text-2xl font-semibold mt-1">{summary.totalHours}h</p>
          </div>
          <div className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4">
            <p className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">Estimated value</p>
            <p className="text-2xl font-semibold mt-1">{money(summary.estimatedValue)}</p>
            {summary.hoursWithoutRate > 0 && (
              <p className="mt-1 text-[11px] text-amber-600 dark:text-amber-400">Excludes {summary.hoursWithoutRate}h with no rate</p>
            )}
          </div>
          <form onSubmit={saveDefaultRate} className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4">
            <p className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">Default hourly rate</p>
            {canSetDefault ? (
              <div className="mt-1 flex items-center gap-2">
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  aria-label="Default hourly rate"
                  placeholder="None"
                  value={defaultRate}
                  onChange={(e) => setDefaultRate(e.target.value)}
                  className="w-28 rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-2 py-1 text-sm"
                />
                <button type="submit" className="text-xs text-[color:var(--accent)] hover:underline">Save</button>
              </div>
            ) : (
              <p className="text-2xl font-semibold mt-1">{summary.defaultRate != null ? `${money(summary.defaultRate)}/h` : 'None'}</p>
            )}
            <p className="mt-1 text-[11px] text-[color:var(--text-muted)]">Used only for projects with no contract or quote rate. Leave empty to require a rate on each project.</p>
            {rateError && <p className="mt-1 text-[11px] text-red-500">{rateError}</p>}
          </form>
        </div>
      )}

      {summary && summary.projectsWithoutRate > 0 && (
        <div className="rounded-xl border border-amber-500/40 bg-amber-500/5 px-4 py-3 text-sm" role="alert">
          <strong>{summary.projectsWithoutRate} project{summary.projectsWithoutRate === 1 ? ' has' : 's have'} no hourly rate</strong> ({summary.hoursWithoutRate}h).
          Their time cannot be invoiced until you set a rate on the project's contract or accepted quote, or set a default rate above.
        </div>
      )}

      {message && (
        <p className="text-sm text-[color:var(--accent)]">
          {message}{' '}
          <Link to="/billing/invoices" className="underline">
            View invoices
          </Link>
        </p>
      )}

      <div className="rounded-xl border border-[color:var(--border-subtle)] overflow-hidden">
        <table className="w-full text-sm">
          <thead className="bg-[color:var(--bg-elevated)] text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">
            <tr>
              <th className="text-left px-4 py-3 font-medium">Project</th>
              <th className="text-right px-4 py-3 font-medium">Hours</th>
              <th className="text-right px-4 py-3 font-medium">Rate</th>
              <th className="text-right px-4 py-3 font-medium">Est. value</th>
              <th className="text-right px-4 py-3 font-medium">Actions</th>
            </tr>
          </thead>
          <tbody>
            {(summary?.projects ?? []).map((p) => (
              <tr key={p.projectId} className="border-t border-[color:var(--border-subtle)]" data-testid="time-row">
                <td className="px-4 py-3">
                  <span className="font-medium">{p.projectKey}</span>
                  <span className="text-[color:var(--text-muted)]"> — {p.projectName}</span>
                  {!p.accountId && (
                    <span className="ml-2 text-[11px] text-amber-600 dark:text-amber-400">no CRM account</span>
                  )}
                </td>
                <td className="px-4 py-3 text-right tabular-nums">{p.hours}</td>
                <td className="px-4 py-3 text-right tabular-nums">
                  {p.rate == null ? (
                    <span className="text-[11px] font-medium text-amber-600 dark:text-amber-400">No rate</span>
                  ) : (
                    <>
                      {money(p.rate)}/h
                      {p.rateSource && <span className="block text-[10px] text-[color:var(--text-muted)]">{RATE_SOURCE[p.rateSource]}</span>}
                    </>
                  )}
                </td>
                <td className="px-4 py-3 text-right tabular-nums">{p.estimatedValue == null ? '—' : money(p.estimatedValue)}</td>
                <td className="px-4 py-3 text-right">
                  {canManage &&
                    (p.rate == null ? (
                      <span className="text-[11px] text-[color:var(--text-muted)]" title="Set a rate on the contract or accepted quote, or a default rate, first">
                        Set a rate first
                      </span>
                    ) : (
                      <button type="button" className="text-xs text-[color:var(--accent)] hover:underline" onClick={() => invoiceProject(p)}>
                        Create draft
                      </button>
                    ))}
                </td>
              </tr>
            ))}
            {(!summary || summary.projects.length === 0) && (
              <tr>
                <td colSpan={5} className="px-4 py-10 text-center text-[color:var(--text-muted)]">
                  No logged time in the last 30 days.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** Add standard taxes (AUT-267): the starter rules for the company's country, added only when ticked. */
function StandardTaxesModal({ token, onClose, onAdded }: { token: string; onClose: () => void; onAdded: () => void }) {
  const [offer, setOffer] = useState<StandardTaxOffer | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [note, setNote] = useState('');
  useEffect(() => {
    billingApi.standardTaxes(token).then((r) => setOffer(r.success && r.data ? r.data : { country: null, rules: [] }));
  }, [token]);
  const add = async () => {
    const r = await billingApi.addStandardTaxes([...picked], token);
    if (!r.success || !r.data) return setNote((r as { message?: string }).message ?? 'Could not add them');
    setNote(`Added ${r.data.added.join(', ') || 'nothing new'}.`);
    setPicked(new Set());
    onAdded();
    billingApi.standardTaxes(token).then((x) => x.success && x.data && setOffer(x.data));
  };
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/40 p-4 sm:p-8" onClick={onClose}>
      <div className="w-full max-w-lg rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-6 space-y-3" onClick={(e) => e.stopPropagation()}>
        <h2 className="text-sm font-bold">Add standard taxes</h2>
        {!offer ? (
          <p className="text-sm text-[color:var(--text-muted)]">Loading…</p>
        ) : !offer.country ? (
          <p className="text-sm text-[color:var(--text-muted)]">Set your company’s country on the company profile first.</p>
        ) : offer.rules.length === 0 ? (
          <p className="text-sm text-[color:var(--text-muted)]">There are no standard taxes for your company’s country yet. Add your rules by hand.</p>
        ) : (
          <>
            <p className="text-xs text-[color:var(--text-muted)]">Tick the ones to add. Each rate shows the official page it was read from and the day it was checked. Check with your accountant before using them.</p>
            <ul className="divide-y divide-[color:var(--border-subtle)] text-sm">
              {offer.rules.map((t) => (
                <li key={t.key} className="py-2">
                  <label className="flex items-start gap-2">
                    <input type="checkbox" disabled={t.added} checked={picked.has(t.key)} onChange={() => setPicked((p) => { const n = new Set(p); if (n.has(t.key)) n.delete(t.key); else n.add(t.key); return n; })} className="mt-1" />
                    <span>
                      <span className="font-medium">{t.name}</span> <span className="text-[color:var(--text-muted)]">{t.code}{t.jurisdiction ? ` · ${t.jurisdiction}` : ''}{t.added ? ' · already added' : ''}</span>
                      <span className="block text-[11px] text-[color:var(--text-muted)]">
                        {[t.note, t.components?.map((c) => `${c.name} ${c.rate}%`).join(' + '), t.validFrom ? `from ${t.validFrom}` : null].filter(Boolean).join(' · ')}. Checked {t.checkedOn} at{' '}
                        <a href={t.source} target="_blank" rel="noreferrer" className="text-[color:var(--accent)] hover:underline">the official page</a>.
                      </span>
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          </>
        )}
        {note && <p className="text-xs text-emerald-600">{note}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" className="px-3 py-2 rounded-lg border border-[color:var(--border-subtle)] text-sm" onClick={onClose}>Close</button>
          <button type="button" className="btn-primary px-4 py-2 rounded-lg text-sm disabled:opacity-50" disabled={!picked.size} onClick={() => void add()}>
            Add {picked.size || ''} {picked.size === 1 ? 'tax' : 'taxes'}
          </button>
        </div>
      </div>
    </div>
  );
}

export function BillingTax() {
  const { token, user } = useAuth();
  const canManage = canAny(user, 'taskflow.billing.tax.manage');
  const [rows, setRows] = useState<BillingTaxRule[]>([]);
  const [modal, setModal] = useState(false);
  const [form, setForm] = useState({
    name: '',
    code: '',
    // No rate to start with: 18% is an Indian rate (AUT-267).
    rate: '' as number | '',
    jurisdiction: '',
    hsnSac: '',
    inclusive: false,
    notes: '',
    parts: '',
    validFrom: '',
    validTo: '',
  });
  const [taxError, setTaxError] = useState('');
  const [standardOpen, setStandardOpen] = useState(false);

  const load = () => {
    if (!token) return;
    billingApi.listTax(token).then((res) => {
      if (res.success && res.data) setRows(res.data as BillingTaxRule[]);
    });
  };

  useEffect(() => {
    load();
  }, [token]);

  async function create(e: FormEvent) {
    e.preventDefault();
    if (!token || !form.name.trim() || !form.code.trim()) return;
    setTaxError('');
    // Parts as "CGST 9, SGST 9" (AUT-149).
    const components = form.parts
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => {
        const m = p.match(/^(.*?)\s+([\d.]+)\s*%?$/);
        return m ? { name: m[1].trim(), rate: Number(m[2]) } : { name: p, rate: NaN };
      });
    if (components.some((c) => !c.name || !Number.isFinite(c.rate))) {
      setTaxError('Write each part as a name and a rate, e.g. CGST 9, SGST 9');
      return;
    }
    if (form.rate === '' && !components.length) {
      setTaxError('Enter the tax rate, e.g. 5 for 5%');
      return;
    }
    const res = await billingApi.createTax(
      {
        name: form.name.trim(),
        code: form.code.trim(),
        rate: form.rate === '' ? undefined : Number(form.rate),
        validFrom: form.validFrom || undefined,
        validTo: form.validTo || undefined,
        jurisdiction: form.jurisdiction.trim() || undefined,
        hsnSac: form.hsnSac.trim() || undefined,
        inclusive: form.inclusive,
        components: components.length ? components : undefined,
        notes: form.notes.trim() || undefined,
      },
      token
    );
    if (!res.success) {
      setTaxError((res as { message?: string }).message ?? 'Could not create the tax rule');
      return;
    }
    setModal(false);
    setForm({ name: '', code: '', rate: '', jurisdiction: '', hsnSac: '', inclusive: false, notes: '', parts: '', validFrom: '', validTo: '' });
    load();
  }

  async function makeDefault(row: BillingTaxRule) {
    if (!token || !canManage) return;
    const res = await billingApi.setDefaultTax(row.isDefault ? null : row._id, token);
    if (!res.success) alert((res as { message?: string }).message ?? 'Could not change the default');
    load();
  }

  async function toggle(row: BillingTaxRule) {
    if (!token || !canManage) return;
    await billingApi.updateTax(row._id, { enabled: !row.enabled }, token);
    load();
  }

  async function remove(id: string) {
    if (!token || !canManage) return;
    if (!confirm('Delete this tax rule?')) return;
    await billingApi.deleteTax(id, token);
    load();
  }

  return (
    <div className="p-8 animate-fade-in w-full px-4 sm:px-6 lg:px-8 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Link to="/billing" className="text-xs text-[color:var(--accent)] hover:underline">
            ← Dashboard
          </Link>
          <h1 className="text-xl font-semibold mt-1">Tax & GST</h1>
          <p className="text-[13px] text-[color:var(--text-muted)]">Tax codes, rates, and HSN/SAC references for invoices.</p>
        </div>
        {canManage && (
          <div className="flex gap-2">
            <button type="button" className="px-4 py-2 rounded-lg text-sm border border-[color:var(--border-subtle)]" onClick={() => setStandardOpen(true)}>
              Add standard taxes
            </button>
            <button type="button" className="btn-primary px-4 py-2 rounded-lg text-sm" onClick={() => setModal(true)}>
              Add tax rule
            </button>
          </div>
        )}
      </div>

      {standardOpen && token && <StandardTaxesModal token={token} onClose={() => setStandardOpen(false)} onAdded={load} />}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {rows.map((r) => (
          <div key={r._id} className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5">
            <div className="flex items-start justify-between gap-2">
              <div>
                <h2 className="font-medium">{r.name}</h2>
                <p className="text-[11px] text-[color:var(--text-muted)] mt-0.5">
                  {r.code} · {r.rate}%{r.inclusive ? ' incl.' : ''}
                  {r.components?.length ? ` (${r.components.map((c) => `${c.name} ${c.rate}%`).join(' + ')})` : ''}
                </p>
                {r.isDefault && <p className="mt-1 text-[11px] text-[color:var(--accent)]">Default for new invoices</p>}
              </div>
              <span className={`text-[11px] ${r.enabled ? 'text-emerald-600 dark:text-emerald-400' : 'text-[color:var(--text-muted)]'}`}>
                {r.enabled ? 'Enabled' : 'Disabled'}
              </span>
            </div>
            {(r.jurisdiction || r.hsnSac) && (
              <p className="mt-2 text-sm text-[color:var(--text-muted)]">
                {[r.jurisdiction, r.hsnSac ? `HSN/SAC ${r.hsnSac}` : null].filter(Boolean).join(' · ')}
              </p>
            )}
            {(r.validFrom || r.validTo) && (
              <p className="mt-1 text-[11px] text-[color:var(--text-muted)]">
                {r.validFrom ? `From ${new Date(r.validFrom).toLocaleDateString()}` : 'Until'} {r.validTo ? `${r.validFrom ? 'to ' : ''}${new Date(r.validTo).toLocaleDateString()}` : ''}
                {r.validTo && new Date(r.validTo) < new Date() ? ' (ended)' : ''}
              </p>
            )}
            {r.checkedOn && (
              <p className="mt-1 text-[11px] text-[color:var(--text-muted)]">
                Rate checked {r.checkedOn}
                {r.sourceUrl && (
                  <>
                    {' '}at{' '}
                    <a href={r.sourceUrl} target="_blank" rel="noreferrer" className="text-[color:var(--accent)] hover:underline">
                      the official page
                    </a>
                  </>
                )}
                . Check with your accountant.
              </p>
            )}
            {canManage && (
              <div className="mt-3 flex gap-3 text-xs">
                <button type="button" className="text-[color:var(--accent)] hover:underline" onClick={() => toggle(r)}>
                  {r.enabled ? 'Disable' : 'Enable'}
                </button>
                {(r.enabled || r.isDefault) && (
                  <button type="button" className="text-[color:var(--accent)] hover:underline" onClick={() => makeDefault(r)}>
                    {r.isDefault ? 'Remove as default' : 'Make default'}
                  </button>
                )}
                <button type="button" className="text-red-400 hover:underline" onClick={() => remove(r._id)}>
                  Delete
                </button>
              </div>
            )}
          </div>
        ))}
        {rows.length === 0 && (
          <div className="col-span-full rounded-xl border border-dashed border-[color:var(--border-subtle)] p-10 text-center text-sm text-[color:var(--text-muted)]">
            No tax rules yet. Add GST/VAT codes to apply on invoices.
          </div>
        )}
      </div>

      {modal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <form onSubmit={create} className="w-full max-w-md rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-6 space-y-3">
            <h2 className="text-lg font-semibold">New tax rule</h2>
            <label className="block text-xs text-[color:var(--text-muted)]">
              Name
              <input
                className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
                value={form.name}
                onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                required
              />
            </label>
            <div className="grid grid-cols-2 gap-3">
              <label className="block text-xs text-[color:var(--text-muted)]">
                Code
                <input
                  className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
                  value={form.code}
                  onChange={(e) => setForm((f) => ({ ...f, code: e.target.value }))}
                  required
                  placeholder="GST18"
                />
              </label>
              <label className="block text-xs text-[color:var(--text-muted)]">
                Rate %
                <input
                  type="number"
                  min={0}
                  className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
                  value={form.rate}
                  placeholder="e.g. 5"
                  onChange={(e) => setForm((f) => ({ ...f, rate: e.target.value === '' ? '' : Number(e.target.value) }))}
                />
              </label>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <label className="block text-xs text-[color:var(--text-muted)]">
                Valid from (optional)
                <input type="date" className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm" value={form.validFrom} onChange={(e) => setForm((f) => ({ ...f, validFrom: e.target.value }))} />
              </label>
              <label className="block text-xs text-[color:var(--text-muted)]">
                Valid to (optional)
                <input type="date" className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm" value={form.validTo} onChange={(e) => setForm((f) => ({ ...f, validTo: e.target.value }))} />
              </label>
            </div>
            <p className="text-[11px] text-[color:var(--text-muted)]">When a rate changes, end this rule and add a new one. Invoices already made keep their rate.</p>
            <div className="grid grid-cols-2 gap-3">
              <label className="block text-xs text-[color:var(--text-muted)]">
                Jurisdiction
                <input
                  className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
                  value={form.jurisdiction}
                  onChange={(e) => setForm((f) => ({ ...f, jurisdiction: e.target.value }))}
                />
              </label>
              <label className="block text-xs text-[color:var(--text-muted)]">
                HSN / SAC
                <HsnSacInput
                  className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
                  value={form.hsnSac}
                  onChange={(v) => setForm((f) => ({ ...f, hsnSac: v }))}
                />
              </label>
            </div>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={form.inclusive} onChange={(e) => setForm((f) => ({ ...f, inclusive: e.target.checked }))} />
              Tax inclusive pricing
            </label>
            <p className="text-[11px] text-[color:var(--text-muted)]">
              With inclusive pricing the price already holds the tax: 118 at 18% is 100 plus 18 tax.
            </p>
            <label className="block text-xs text-[color:var(--text-muted)]">
              Parts shown separately (optional)
              <input
                className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
                value={form.parts}
                onChange={(e) => setForm((f) => ({ ...f, parts: e.target.value }))}
                placeholder="CGST 9, SGST 9"
              />
              <span className="mt-1 block text-[11px]">The parts must add up to the rate. They show on the invoice and post as separate lines.</span>
            </label>
            {taxError && <p className="text-[11px] text-red-500">{taxError}</p>}
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" className="px-3 py-2 text-sm rounded-lg border border-[color:var(--border-subtle)]" onClick={() => setModal(false)}>
                Cancel
              </button>
              <button type="submit" className="btn-primary px-4 py-2 rounded-lg text-sm">
                Create
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
