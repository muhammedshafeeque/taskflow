import { useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { useAuth } from '../../contexts/useAuth';
import {
  customerInvoicesApi,
  type BillingInvoice,
  type PortalInvoice,
  type PortalInvoiceRow,
  type PortalStatement,
} from '../../lib/api';
import { userHasPermission } from '../../utils/permissions';
import { CUSTOMER_PERMISSIONS } from '@shared/constants/permissions';
import { downloadInvoicePdfFromInvoice } from '../../lib/invoicePdf';

function money(n: number, currency: string): string {
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: 2 }).format(n || 0);
  } catch {
    return `${(n || 0).toFixed(2)} ${currency}`;
  }
}

const day = (d?: string | null) => (d ? new Date(d).toLocaleDateString() : '—');
const isoDay = (d: Date) => d.toISOString().slice(0, 10);

const STATUS_STYLE: Record<string, string> = {
  paid: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400',
  overdue: 'bg-red-500/15 text-red-600 dark:text-red-400',
  sent: 'bg-sky-500/15 text-sky-600 dark:text-sky-400',
};
const STATUS_LABEL: Record<string, string> = { paid: 'Paid', overdue: 'Overdue', sent: 'Due' };

function StatusBadge({ status }: { status: string }) {
  return <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${STATUS_STYLE[status] ?? ''}`}>{STATUS_LABEL[status] ?? status}</span>;
}

/** Pay through the payment link: an existing one, or a new one for what is left to pay. */
function usePay(token: string | null) {
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  async function pay(id: string, payUrl: string | null) {
    if (payUrl) {
      window.location.assign(payUrl);
      return;
    }
    if (!token) return;
    setBusy(id);
    setError('');
    const res = await customerInvoicesApi.pay(id, token);
    setBusy('');
    if (res.success && res.data?.url) window.location.assign(res.data.url);
    else setError(res.message ?? 'Online payment is not available right now.');
  }
  return { pay, busy, error };
}

/**
 * Portal: the organisation's invoices (sent, overdue and paid; never drafts), each to open, download and pay online,
 * and a statement of invoices, payments and credit notes with the balance due (AUT-153).
 */
export default function PortalInvoices() {
  const { id } = useParams();
  const [searchParams] = useSearchParams();
  const tab = searchParams.get('tab') === 'statement' ? 'statement' : 'invoices';
  const { user } = useAuth();
  const canPay = Boolean(user?.isOrgAdmin || userHasPermission(user?.customerPermissions ?? [], CUSTOMER_PERMISSIONS.INVOICE.INVOICE.PAY));

  if (id) return <InvoiceView id={id} canPay={canPay} paidReturn={searchParams.get('paid') === '1'} />;
  return (
    <div className="p-4 md:p-8 animate-fade-in space-y-6 max-w-5xl">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">Invoices</h1>
          <p className="text-sm text-[color:var(--text-muted)] mt-1">Your invoices, what is still to pay, and your statement of account.</p>
        </div>
        <div className="flex gap-1 rounded-lg border border-[color:var(--border-subtle)] p-1 text-sm">
          <Link to="/portal/invoices" className={`rounded-md px-3 py-1 ${tab === 'invoices' ? 'bg-[color:var(--accent)]/15 text-[color:var(--accent)]' : 'text-[color:var(--text-muted)]'}`}>
            Invoices
          </Link>
          <Link to="/portal/invoices?tab=statement" className={`rounded-md px-3 py-1 ${tab === 'statement' ? 'bg-[color:var(--accent)]/15 text-[color:var(--accent)]' : 'text-[color:var(--text-muted)]'}`}>
            Statement
          </Link>
        </div>
      </div>
      {tab === 'statement' ? <StatementView /> : <InvoiceList canPay={canPay} />}
    </div>
  );
}

function InvoiceList({ canPay }: { canPay: boolean }) {
  const { token } = useAuth();
  const [data, setData] = useState<{ invoices: PortalInvoiceRow[]; owed: Array<{ currency: string; balance: number; overdue: number }> } | null>(null);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<'all' | 'open' | 'paid'>('all');
  const { pay, busy, error: payError } = usePay(token);

  useEffect(() => {
    if (!token) return;
    void customerInvoicesApi.list(token).then((r) => {
      if (r.success && r.data) setData(r.data);
      else setError(r.message ?? 'Could not load your invoices');
    });
  }, [token]);

  if (error) return <div className="rounded-xl border border-red-500/30 bg-red-500/10 p-6 text-sm text-red-400">{error}</div>;
  if (!data) return <p className="text-sm text-[color:var(--text-muted)]">Loading…</p>;
  const rows = data.invoices.filter((i) => (filter === 'open' ? i.status !== 'paid' : filter === 'paid' ? i.status === 'paid' : true));

  return (
    <>
      {data.owed.length > 0 ? (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {data.owed.map((o) => (
            <div key={o.currency} className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4">
              <p className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">To pay ({o.currency})</p>
              <p className="text-2xl font-semibold mt-1">{money(o.balance, o.currency)}</p>
              {o.overdue > 0 && <p className="mt-1 text-xs text-red-500">{money(o.overdue, o.currency)} overdue</p>}
            </div>
          ))}
        </div>
      ) : (
        data.invoices.length > 0 && <p className="text-sm text-[color:var(--text-muted)]">Nothing to pay right now.</p>
      )}

      <div className="flex gap-2 text-xs">
        {(['all', 'open', 'paid'] as const).map((f) => (
          <button
            key={f}
            type="button"
            onClick={() => setFilter(f)}
            className={`rounded-full border px-3 py-1 ${filter === f ? 'border-[color:var(--accent)] text-[color:var(--accent)]' : 'border-[color:var(--border-subtle)] text-[color:var(--text-muted)]'}`}
          >
            {f === 'all' ? 'All' : f === 'open' ? 'To pay' : 'Paid'}
          </button>
        ))}
      </div>
      {payError && <p className="text-sm text-red-500">{payError}</p>}

      {rows.length === 0 ? (
        <div className="rounded-xl border border-[color:var(--border-subtle)] p-12 text-center text-sm text-[color:var(--text-muted)]">No invoices here yet.</div>
      ) : (
        <div className="rounded-xl border border-[color:var(--border-subtle)] overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-[color:var(--bg-elevated)] text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">
              <tr>
                <th className="text-left px-4 py-3 font-medium">Invoice</th>
                <th className="text-left px-4 py-3 font-medium">Issued</th>
                <th className="text-left px-4 py-3 font-medium">Due</th>
                <th className="text-left px-4 py-3 font-medium">Status</th>
                <th className="text-right px-4 py-3 font-medium">Total</th>
                <th className="text-right px-4 py-3 font-medium">To pay</th>
                <th className="px-4 py-3" />
              </tr>
            </thead>
            <tbody>
              {rows.map((i) => (
                <tr key={i._id} className="border-t border-[color:var(--border-subtle)]">
                  <td className="px-4 py-3">
                    <Link to={`/portal/invoices/${i._id}`} className="font-medium text-[color:var(--accent)] hover:underline">
                      {i.number}
                    </Link>
                    {(i.project?.name || i.contract?.title) && <p className="text-[11px] text-[color:var(--text-muted)]">{i.contract?.title ?? i.project?.name}</p>}
                  </td>
                  <td className="px-4 py-3">{day(i.issueDate)}</td>
                  <td className="px-4 py-3">{day(i.dueDate)}</td>
                  <td className="px-4 py-3">
                    <StatusBadge status={i.status} />
                  </td>
                  <td className="px-4 py-3 text-right tabular-nums">{money(i.total, i.currency)}</td>
                  <td className="px-4 py-3 text-right tabular-nums">{i.balance > 0 ? money(i.balance, i.currency) : '—'}</td>
                  <td className="px-4 py-3 text-right">
                    {canPay && i.balance > 0 && (i.payUrl || i.canPayOnline) && (
                      <button type="button" disabled={busy === i._id} onClick={() => void pay(i._id, i.payUrl)} className="btn-primary rounded-lg px-3 py-1 text-xs">
                        {busy === i._id ? 'Opening…' : 'Pay'}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function InvoiceView({ id, canPay, paidReturn }: { id: string; canPay: boolean; paidReturn: boolean }) {
  const { token } = useAuth();
  const [inv, setInv] = useState<PortalInvoice | null>(null);
  const [error, setError] = useState('');
  const { pay, busy, error: payError } = usePay(token);

  useEffect(() => {
    if (!token) return;
    void customerInvoicesApi.get(id, token).then((r) => {
      if (r.success && r.data) setInv(r.data);
      else setError(r.message ?? 'Invoice not found');
    });
  }, [token, id]);

  return (
    <div className="p-4 md:p-8 animate-fade-in space-y-5 max-w-4xl">
      <Link to="/portal/invoices" className="text-xs text-[color:var(--accent)] hover:underline">
        ← Invoices
      </Link>
      {error ? (
        <div className="rounded-xl border border-red-500/30 bg-red-500/10 p-6 text-sm text-red-400">{error}</div>
      ) : !inv ? (
        <p className="text-sm text-[color:var(--text-muted)]">Loading…</p>
      ) : (
        <>
          {paidReturn && inv.balance > 0 && (
            <div className="rounded-xl border border-sky-500/30 bg-sky-500/10 px-4 py-3 text-sm">Thank you. Your payment is being confirmed and will show here shortly.</div>
          )}
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h1 className="text-xl font-semibold flex items-center gap-2">
                Invoice {inv.number} <StatusBadge status={inv.status} />
              </h1>
              <p className="text-sm text-[color:var(--text-muted)] mt-1">
                Issued {day(inv.issueDate)}
                {inv.dueDate ? ` · due ${day(inv.dueDate)}` : ''}
                {inv.paymentTerms ? ` · ${inv.paymentTerms}` : ''}
                {inv.poNumber ? ` · PO ${inv.poNumber}` : ''}
              </p>
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                className="rounded-lg border border-[color:var(--border-subtle)] px-3 py-1.5 text-sm"
                onClick={() => downloadInvoicePdfFromInvoice(inv as unknown as BillingInvoice, inv.seller?.name)}
              >
                Download PDF
              </button>
              {canPay && inv.balance > 0 && (inv.payUrl || inv.canPayOnline) && (
                <button type="button" disabled={busy === inv._id} onClick={() => void pay(inv._id, inv.payUrl)} className="btn-primary rounded-lg px-3 py-1.5 text-sm">
                  {busy === inv._id ? 'Opening…' : `Pay ${money(inv.balance, inv.currency)}`}
                </button>
              )}
            </div>
          </div>
          {payError && <p className="text-sm text-red-500">{payError}</p>}

          <div className="rounded-xl border border-[color:var(--border-subtle)] overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-[color:var(--bg-elevated)] text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">
                <tr>
                  <th className="text-left px-4 py-3 font-medium">Description</th>
                  <th className="text-right px-4 py-3 font-medium">Qty</th>
                  <th className="text-right px-4 py-3 font-medium">Price</th>
                  <th className="text-right px-4 py-3 font-medium">Tax</th>
                  <th className="text-right px-4 py-3 font-medium">Amount</th>
                </tr>
              </thead>
              <tbody>
                {inv.lines.map((l, i) => (
                  <tr key={i} className="border-t border-[color:var(--border-subtle)]">
                    <td className="px-4 py-3">
                      {l.description}
                      {(l.periodStart || l.periodEnd) && (
                        <p className="text-[11px] text-[color:var(--text-muted)]">
                          {day(l.periodStart)} – {day(l.periodEnd)}
                        </p>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right tabular-nums">{l.quantity}</td>
                    <td className="px-4 py-3 text-right tabular-nums">{money(l.unitPrice, inv.currency)}</td>
                    <td className="px-4 py-3 text-right tabular-nums">{l.taxRate ? `${l.taxRate}%` : '—'}</td>
                    <td className="px-4 py-3 text-right tabular-nums">{money(l.amount, inv.currency)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="ml-auto max-w-xs space-y-1 text-sm">
            <Row label="Subtotal" value={money(inv.subtotal, inv.currency)} />
            {inv.taxBreakdown && inv.taxBreakdown.length > 1
              ? inv.taxBreakdown.map((p) => <Row key={`${p.name}${p.rate}`} label={`${p.name} ${p.rate}%`} value={money(p.amount, inv.currency)} />)
              : inv.taxTotal > 0 && <Row label="Tax" value={money(inv.taxTotal, inv.currency)} />}
            <Row label="Total" value={money(inv.total, inv.currency)} bold />
            {inv.payments.map((p, i) => (
              <Row key={`p${i}`} label={`Paid ${day(p.date)}`} value={`− ${money(p.amount, inv.currency)}`} />
            ))}
            {inv.payments.length === 0 && inv.amountPaid > 0 && <Row label="Paid" value={`− ${money(inv.amountPaid, inv.currency)}`} />}
            {inv.creditNotes.map((c) => (
              <Row key={c.number} label={`Credit note ${c.number}`} value={`− ${money(c.amount, inv.currency)}`} />
            ))}
            <Row label="To pay" value={money(inv.balance, inv.currency)} bold />
          </div>
          {inv.notes?.trim() && <p className="whitespace-pre-wrap rounded-xl border border-[color:var(--border-subtle)] p-4 text-sm text-[color:var(--text-muted)]">{inv.notes}</p>}
        </>
      )}
    </div>
  );
}

function Row({ label, value, bold }: { label: string; value: string; bold?: boolean }) {
  return (
    <div className={`flex justify-between gap-4 ${bold ? 'font-semibold' : 'text-[color:var(--text-muted)]'}`}>
      <span>{label}</span>
      <span className="tabular-nums text-[color:var(--text-primary)]">{value}</span>
    </div>
  );
}

function StatementView() {
  const { token } = useAuth();
  const [range, setRange] = useState(() => {
    const to = new Date();
    const from = new Date(to.getTime() - 364 * 24 * 60 * 60 * 1000);
    return { from: isoDay(from), to: isoDay(to) };
  });
  const [data, setData] = useState<PortalStatement | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!token) return;
    void customerInvoicesApi.statement(token, range).then((r) => {
      if (r.success && r.data) {
        setData(r.data);
        setError('');
      } else setError(r.message ?? 'Could not load your statement');
    });
  }, [token, range]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3 text-sm">
        <label className="space-y-1">
          <span className="block text-[11px] text-[color:var(--text-muted)]">From</span>
          <input type="date" value={range.from} onChange={(e) => setRange((r) => ({ ...r, from: e.target.value }))} className="rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-2 py-1" />
        </label>
        <label className="space-y-1">
          <span className="block text-[11px] text-[color:var(--text-muted)]">To</span>
          <input type="date" value={range.to} onChange={(e) => setRange((r) => ({ ...r, to: e.target.value }))} className="rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-2 py-1" />
        </label>
      </div>
      {error ? (
        <div className="rounded-xl border border-red-500/30 bg-red-500/10 p-6 text-sm text-red-400">{error}</div>
      ) : !data ? (
        <p className="text-sm text-[color:var(--text-muted)]">Loading…</p>
      ) : data.statements.length === 0 ? (
        <div className="rounded-xl border border-[color:var(--border-subtle)] p-12 text-center text-sm text-[color:var(--text-muted)]">No invoices yet.</div>
      ) : (
        data.statements.map((s) => (
          <div key={s.currency} className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-4">
              {[
                ['Brought forward', s.openingBalance],
                ['Invoiced', s.invoiced],
                ['Paid and credited', s.paidAndCredited],
                ['Balance due', s.balanceDue],
              ].map(([label, value]) => (
                <div key={label as string} className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-3">
                  <p className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">{label}</p>
                  <p className="text-lg font-semibold mt-1">{money(value as number, s.currency)}</p>
                </div>
              ))}
            </div>
            <div className="rounded-xl border border-[color:var(--border-subtle)] overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-[color:var(--bg-elevated)] text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">
                  <tr>
                    <th className="text-left px-4 py-3 font-medium">Date</th>
                    <th className="text-left px-4 py-3 font-medium">Details</th>
                    <th className="text-right px-4 py-3 font-medium">Charged</th>
                    <th className="text-right px-4 py-3 font-medium">Paid or credited</th>
                    <th className="text-right px-4 py-3 font-medium">Balance</th>
                  </tr>
                </thead>
                <tbody>
                  <tr className="border-t border-[color:var(--border-subtle)] text-[color:var(--text-muted)]">
                    <td className="px-4 py-2">{day(data.from)}</td>
                    <td className="px-4 py-2">Balance brought forward</td>
                    <td />
                    <td />
                    <td className="px-4 py-2 text-right tabular-nums">{money(s.openingBalance, s.currency)}</td>
                  </tr>
                  {s.entries.map((e, i) => (
                    <tr key={i} className="border-t border-[color:var(--border-subtle)]">
                      <td className="px-4 py-2">{day(e.date)}</td>
                      <td className="px-4 py-2">
                        {e.invoiceId ? (
                          <Link to={`/portal/invoices/${e.invoiceId}`} className="hover:underline">
                            {e.description}
                          </Link>
                        ) : (
                          e.description
                        )}
                      </td>
                      <td className="px-4 py-2 text-right tabular-nums">{e.debit ? money(e.debit, s.currency) : ''}</td>
                      <td className="px-4 py-2 text-right tabular-nums">{e.credit ? money(e.credit, s.currency) : ''}</td>
                      <td className="px-4 py-2 text-right tabular-nums">{money(e.balance, s.currency)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ))
      )}
    </div>
  );
}
