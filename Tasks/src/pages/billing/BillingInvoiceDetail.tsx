import { useEffect, useState, type FormEvent } from 'react';
import { quantityWithUnit } from '../../components/billing/units';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useAuth } from '../../contexts/useAuth';
import ApprovalStatusPanel from '../../components/ApprovalStatusPanel';
import { useAppDisplayName } from '../../hooks/useAppDisplayName';
import { canAny } from '../../utils/moduleAccess';
import { money } from '../../components/moduleFormat';
import { api, billingApi, type BillingInvoice, type BillingInvoiceLine } from '../../lib/api';
import { billingTypeLabel } from '../../lib/billingLineUtils';
import { ModuleLoader } from '../../components/loaders/ModuleLoader';
import RecordLinksPanel from '../../components/RecordLinksPanel';
import InvoicePayments from './InvoicePayments';
import { PAYMENT_METHOD_LABELS } from './paymentMethodLabels';
import InvoiceReminders from './InvoiceReminders';
import type { BillingPaymentMethod } from '../../lib/api';
import PinButton from '../../components/bookmarks/PinButton';

function refId(ref?: string | { _id: string }): string {
  if (!ref) return '';
  return typeof ref === 'string' ? ref : ref._id;
}

function refName(ref?: string | { _id?: string; name?: string; title?: string; key?: string }): string {
  if (!ref) return '—';
  if (typeof ref === 'string') return ref;
  if ('key' in ref && ref.key) return `${ref.name ?? ref.key} (${ref.key})`;
  return ref.name || ref.title || '—';
}

function fmtDate(d?: string): string {
  if (!d) return '—';
  return new Date(d).toLocaleDateString();
}

function statusClass(status: string): string {
  switch (status) {
    case 'paid':
      return 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30';
    case 'sent':
      return 'bg-sky-500/15 text-sky-400 border-sky-500/30';
    case 'overdue':
      return 'bg-amber-500/15 text-amber-400 border-amber-500/30';
    case 'void':
      return 'bg-red-500/15 text-red-400 border-red-500/30';
    default:
      return 'bg-[color:var(--bg-page)] text-[color:var(--text-muted)] border-[color:var(--border-subtle)]';
  }
}

function lineQtyDisplay(line: BillingInvoiceLine): string {
  // A line with a unit reads "10 hours" (AUT-269); older lines keep their wording.
  const withUnit = quantityWithUnit(line.quantity, line.unit);
  if (withUnit) return withUnit;
  const type = line.billingType ?? 'fixed';
  if (type === 'hourly' || type === 'support') return `${line.quantity} hrs`;
  if (type === 'retainer' || type === 'amc') return `${line.quantity} mo`;
  return String(line.quantity);
}

function lineRateDisplay(line: BillingInvoiceLine, currency: string): string {
  const type = line.billingType ?? 'fixed';
  const fmt = (n: number) => {
    try {
      return new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: 2 }).format(n);
    } catch {
      return `${n.toFixed(2)} ${currency}`;
    }
  };
  if (type === 'hourly' || type === 'support') return `${fmt(line.unitPrice)}/hr`;
  if (type === 'retainer' || type === 'amc') return `${fmt(line.unitPrice)}/mo`;
  return fmt(line.unitPrice);
}

export default function BillingInvoiceDetail() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { token, user } = useAuth();
  const companyName = useAppDisplayName();
  const canManage = canAny(user, 'taskflow.billing.invoice.manage');
  const canCreate = canAny(user, 'taskflow.billing.invoice.create', 'taskflow.billing.invoice.manage');

  const [invoice, setInvoice] = useState<BillingInvoice | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [actionMsg, setActionMsg] = useState('');
  const [actionBusy, setActionBusy] = useState(false);
  const [payOpen, setPayOpen] = useState(false);
  const [payAmount, setPayAmount] = useState(0);
  const [payForm, setPayForm] = useState({ date: new Date().toISOString().slice(0, 10), method: 'bank_transfer' as BillingPaymentMethod, reference: '', fees: 0, taxWithheld: 0 });
  const [paymentsKey, setPaymentsKey] = useState(0);
  const [payments, setPayments] = useState<{ enabled: boolean; provider: string | null } | null>(null);
  const [payLink, setPayLink] = useState('');
  const [voiding, setVoiding] = useState(false);
  const [voidReason, setVoidReason] = useState('');
  /** An invoice with payments is voided only once the person agrees the money stays as the customer's credit (AUT-307). */
  const [voidToCredit, setVoidToCredit] = useState(false);

  useEffect(() => {
    if (token) billingApi.paymentsStatus(token).then((r) => setPayments(r.success && r.data ? r.data : null));
  }, [token]);

  async function handlePaymentLink() {
    if (!token || !invoice) return;
    setActionBusy(true);
    const res = await billingApi.createPaymentLink(invoice._id, undefined, token);
    setActionBusy(false);
    if (res.success && res.data) {
      setPayLink(res.data.url);
      void navigator.clipboard?.writeText(res.data.url).catch(() => undefined);
      setActionMsg('Payment link copied — share it with the customer. The invoice updates automatically when they pay.');
    } else setActionMsg(res.message ?? 'Could not create payment link');
  }

  async function handleEmail() {
    if (!token || !invoice) return;
    const toEmail = prompt('Send invoice to (email)');
    if (!toEmail) return;
    const message = prompt('Message (optional)') ?? undefined;
    setActionBusy(true);
    // The server attaches the invoice PDF made from the workspace template (AUT-155).
    const r = await api.post(`/billing/invoices/${invoice._id}/email`, { toEmail, message, companyName }, token);
    setActionBusy(false);
    if (!r.success) return alert(r.message);
    alert('Invoice emailed.');
    load();
  }

  const load = () => {
    if (!token || !id) return;
    setLoading(true);
    billingApi.getInvoice(id, token).then((res) => {
      setLoading(false);
      if (res.success && res.data) setInvoice(res.data as BillingInvoice);
      else setError((res as { message?: string }).message ?? 'Invoice not found');
    });
  };

  useEffect(() => {
    load();
  }, [token, id]);

  async function handleSend() {
    if (!token || !invoice || !canManage) return;
    setActionBusy(true);
    setActionMsg('');
    const res = await billingApi.updateInvoice(invoice._id, { status: 'sent' }, token);
    setActionBusy(false);
    if (res.success && res.data) {
      setInvoice(res.data as BillingInvoice);
      setActionMsg('Invoice marked as sent.');
    } else {
      setActionMsg((res as { message?: string }).message ?? 'Failed to send');
    }
  }

  /** A sent invoice can't be edited or deleted; it is voided with a reason and stays in the list (AUT-145). */
  async function handleVoid() {
    if (!token || !invoice || !canManage || !voidReason.trim()) return;
    const paid = (invoice.amountPaid ?? 0) > 0;
    if (paid && !voidToCredit) return;
    setActionBusy(true);
    setActionMsg('');
    const res = await billingApi.updateInvoice(invoice._id, { status: 'void', voidReason: voidReason.trim(), ...(paid ? { paymentsTo: 'credit' } : {}) }, token);
    setActionBusy(false);
    if (res.success && res.data) {
      setInvoice(res.data as BillingInvoice);
      setVoiding(false);
      setVoidReason('');
      setVoidToCredit(false);
      setPaymentsKey((k) => k + 1);
      setActionMsg(paid ? 'Invoice voided. What was paid is now the customer\'s credit, under Payments.' : 'Invoice voided.');
    } else {
      setActionMsg((res as { message?: string }).message ?? 'Failed to void');
    }
  }

  async function handleDelete() {
    if (!token || !invoice || !canManage) return;
    if (!confirm('Delete this draft invoice?')) return;
    setActionBusy(true);
    const res = await billingApi.deleteInvoice(invoice._id, token);
    setActionBusy(false);
    if (res.success) navigate('/billing/invoices');
    else setActionMsg((res as { message?: string }).message ?? 'Delete failed');
  }

  async function recordPayment(e: FormEvent) {
    e.preventDefault();
    if (!token || !invoice) return;
    const balance = Math.round((invoice.total - (invoice.amountPaid ?? 0) - (invoice.amountCredited ?? 0)) * 100) / 100;
    setActionBusy(true);
    // More than the balance is kept as the customer's credit (AUT-150).
    const res = await billingApi.recordPayment(
      invoice._id,
      {
        amount: payAmount,
        date: payForm.date,
        method: payForm.method,
        reference: payForm.reference.trim() || undefined,
        fees: payForm.fees || undefined,
        taxWithheld: payForm.taxWithheld || undefined,
      },
      token
    );
    setActionBusy(false);
    if (res.success && res.data) {
      setInvoice(res.data as BillingInvoice);
      setPayOpen(false);
      setPaymentsKey((k) => k + 1);
      setActionMsg(payAmount > balance + 0.005 ? `Payment recorded. ${money(payAmount - balance, invoice.currency)} is kept as the customer's credit.` : 'Payment recorded.');
    } else {
      setActionMsg((res as { message?: string }).message ?? 'Payment failed');
    }
  }

  if (loading) {
    return <ModuleLoader label="Loading invoice…" />;
  }

  if (error || !invoice) {
    return (
      <div className="p-8 space-y-3">
        <Link to="/billing/invoices" className="text-xs text-[color:var(--accent)] hover:underline">
          ← Invoices
        </Link>
        <p className="text-red-400">{error || 'Invoice not found'}</p>
      </div>
    );
  }

  const isDraft = invoice.status === 'draft';
  const balance = Math.round((invoice.total - (invoice.amountPaid ?? 0)) * 100) / 100;
  const currency = invoice.currency || 'USD';

  return (
    <div className="p-8 animate-fade-in w-full px-4 sm:px-6 lg:px-8 space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <Link to="/billing/invoices" className="text-xs text-[color:var(--accent)] hover:underline">
            ← Invoices
          </Link>
          <div className="flex min-w-0 items-center gap-2"><h1 className="text-xl font-semibold mt-1">{invoice.number}</h1>{id && <PinButton type="invoice" id={id} />}</div>
          <p className="text-[13px] text-[color:var(--text-muted)]">
            {refName(invoice.accountId)}
            {invoice.projectId && (
              <>
                {' · '}
                <Link to={`/projects/${refId(invoice.projectId)}/dashboard`} className="text-[color:var(--accent)] hover:underline">
                  {refName(invoice.projectId)}
                </Link>
              </>
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className={`inline-flex px-2.5 py-1 rounded-full text-xs border capitalize ${statusClass(invoice.status)}`}>
            {invoice.status}
          </span>
          <button
            type="button"
            className="px-3 py-1.5 rounded-lg border border-[color:var(--border-subtle)] text-sm"
            onClick={() => token && void billingApi.downloadInvoicePdf(invoice._id, invoice.number, token).then((r) => !r.success && setActionMsg(r.message ?? 'Could not make the PDF'))}
          >
            Download PDF
          </button>
          {canManage && invoice.status !== 'void' && (
            <button type="button" disabled={actionBusy} className="px-3 py-1.5 rounded-lg border border-[color:var(--border-subtle)] text-sm" onClick={() => void handleEmail()}>
              Email
            </button>
          )}
          {isDraft && canCreate && (
            <Link to={`/billing/invoices/${invoice._id}/edit`} className="btn-primary px-3 py-1.5 rounded-lg text-sm">
              Edit draft
            </Link>
          )}
          {canManage && isDraft && (
            <button type="button" disabled={actionBusy} className="btn-primary px-3 py-1.5 rounded-lg text-sm" onClick={() => void handleSend()}>
              Mark sent
            </button>
          )}
          {canManage && !isDraft && invoice.status !== 'paid' && invoice.status !== 'void' && (
            <button
              type="button"
              className="px-3 py-1.5 rounded-lg border border-emerald-500/40 text-emerald-600 dark:text-emerald-400 text-sm"
              onClick={() => {
                setPayAmount(balance);
                setPayForm({ date: new Date().toISOString().slice(0, 10), method: 'bank_transfer', reference: '', fees: 0, taxWithheld: 0 });
                setPayOpen(true);
              }}
            >
              Record payment
            </button>
          )}
          {canManage && payments?.enabled && !isDraft && invoice.status !== 'paid' && invoice.status !== 'void' && (
            <button
              type="button"
              disabled={actionBusy}
              className="px-3 py-1.5 rounded-lg border border-[color:var(--accent)]/40 text-[color:var(--accent)] text-sm"
              onClick={() => void handlePaymentLink()}
              title={`Create a ${payments.provider} payment link for the outstanding balance`}
            >
              {payLink ? 'Copy payment link' : 'Payment link'}
            </button>
          )}
          {canManage && invoice.status !== 'void' && !isDraft && !voiding && (
            <button type="button" disabled={actionBusy} className="text-sm text-red-400 hover:underline" onClick={() => setVoiding(true)}>
              Void
            </button>
          )}
          {canManage && isDraft && (
            <button type="button" disabled={actionBusy} className="text-sm text-red-400 hover:underline" onClick={() => void handleDelete()}>
              Delete
            </button>
          )}
        </div>
      </div>

      {invoice.taxNeedsReview && isDraft && (
        <p className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-700 dark:text-amber-300">
          No tax rule was set for this subscription, its account or the workspace, so this invoice has no tax yet. Edit the draft and choose
          the tax rule before sending it.
        </p>
      )}

      {voiding && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <input
            className="flex-1 min-w-[16rem] rounded-lg border border-[color:var(--border-subtle)] bg-transparent px-3 py-1.5"
            placeholder="Why is this invoice voided?"
            aria-label="Reason for voiding"
            value={voidReason}
            onChange={(e) => setVoidReason(e.target.value)}
          />
          <button
            type="button"
            className="rounded-lg border border-red-500/40 px-3 py-1.5 text-red-400"
            disabled={actionBusy || !voidReason.trim() || ((invoice.amountPaid ?? 0) > 0 && !voidToCredit)}
            onClick={() => void handleVoid()}
          >
            Void invoice
          </button>
          <button type="button" className="btn-secondary rounded-lg px-3 py-1.5" onClick={() => { setVoiding(false); setVoidToCredit(false); }}>
            Cancel
          </button>
          {(invoice.amountCredited ?? 0) > 0 && (
            <p className="w-full text-amber-600 dark:text-amber-300">
              {money(invoice.amountCredited ?? 0, currency)} of this invoice was credited by credit notes, so it can't be voided. Issue a credit note for the
              rest instead.
            </p>
          )}
          {(invoice.amountPaid ?? 0) > 0 && (
            <label className="flex w-full items-start gap-2">
              <input type="checkbox" className="mt-0.5" checked={voidToCredit} onChange={(e) => setVoidToCredit(e.target.checked)} />
              <span>
                {money(invoice.amountPaid ?? 0, currency)} was paid on this invoice. Keep it as the customer's credit, to put on another invoice or
                refund from Payments.
              </span>
            </label>
          )}
        </div>
      )}
      {invoice.status === 'void' && invoice.voidReason && <p className="text-sm text-[color:var(--text-muted)]">Voided: {invoice.voidReason}</p>}

      {actionMsg && <p className="text-sm text-[color:var(--accent)]">{actionMsg}</p>}

      <ApprovalStatusPanel recordType="invoice" recordId={invoice._id} refreshKey={`${invoice.status}|${actionMsg}`} actionLabel="mark it sent or email it" />

      <section className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 grid gap-4 sm:grid-cols-2 lg:grid-cols-3 text-sm">
        <div>
          <p className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">Issue date</p>
          <p className="mt-1">{fmtDate(invoice.issueDate)}</p>
        </div>
        <div>
          <p className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">Due date</p>
          <p className="mt-1">{fmtDate(invoice.dueDate)}</p>
        </div>
        <div>
          <p className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">Payment terms</p>
          <p className="mt-1">{invoice.paymentTerms || '—'}</p>
        </div>
        <div>
          <p className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">PO number</p>
          <p className="mt-1">{invoice.poNumber || '—'}</p>
        </div>
        <div>
          <p className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">Service period</p>
          <p className="mt-1">
            {invoice.servicePeriodStart || invoice.servicePeriodEnd
              ? `${fmtDate(invoice.servicePeriodStart)} – ${fmtDate(invoice.servicePeriodEnd)}`
              : '—'}
          </p>
        </div>
        <div>
          <p className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">Contract</p>
          <p className="mt-1">
            {invoice.contractId ? (
              <Link to={`/contracts/${refId(invoice.contractId)}`} className="text-[color:var(--accent)] hover:underline">
                {refName(invoice.contractId)}
              </Link>
            ) : (
              '—'
            )}
          </p>
        </div>
      </section>

      <section className="rounded-xl border border-[color:var(--border-subtle)] overflow-hidden">
        <table className="w-full text-sm">
          <thead className="bg-[color:var(--bg-elevated)] text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">
            <tr>
              <th className="text-left px-4 py-3 font-medium">Description</th>
              <th className="text-left px-4 py-3 font-medium">Type</th>
              <th className="text-left px-4 py-3 font-medium">Period</th>
              <th className="text-right px-4 py-3 font-medium">{isDraft ? 'Qty' : 'Quantity'}</th>
              <th className="text-right px-4 py-3 font-medium">Rate</th>
              <th className="text-right px-4 py-3 font-medium">Amount</th>
            </tr>
          </thead>
          <tbody>
            {(invoice.lines ?? []).map((line, i) => (
              <tr key={i} className="border-t border-[color:var(--border-subtle)]">
                <td className="px-4 py-3">
                  <span className="font-medium">{line.description}</span>
                  {line.category && <span className="block text-[11px] text-[color:var(--text-muted)]">{line.category}</span>}
                  {(line.discountPercent ?? 0) > 0 && (
                    <span className="block text-[11px] text-emerald-600 dark:text-emerald-400">{line.discountPercent}% discount</span>
                  )}
                </td>
                <td className="px-4 py-3 text-[color:var(--text-muted)]">{billingTypeLabel(line.billingType)}</td>
                <td className="px-4 py-3 text-[color:var(--text-muted)] text-xs">
                  {line.periodStart || line.periodEnd
                    ? `${fmtDate(line.periodStart)} – ${fmtDate(line.periodEnd)}`
                    : '—'}
                </td>
                <td className="px-4 py-3 text-right tabular-nums">{lineQtyDisplay(line)}</td>
                <td className="px-4 py-3 text-right tabular-nums">{lineRateDisplay(line, currency)}</td>
                <td className="px-4 py-3 text-right tabular-nums font-medium">{money(line.amount, currency)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="border-t border-[color:var(--border-subtle)] px-4 py-4 flex flex-col items-end gap-1 text-sm">
          <div className="text-[color:var(--text-muted)]">
            Subtotal <span className="text-[color:var(--text-primary)] tabular-nums ml-3">{money(invoice.subtotal, currency)}</span>
          </div>
          {invoice.taxBreakdown && invoice.taxBreakdown.length > 1 ? (
            invoice.taxBreakdown.map((p) => (
              <div key={`${p.name}-${p.rate}`} className="text-[color:var(--text-muted)]">
                {p.name} {p.rate}%{' '}
                <span className="text-[color:var(--text-primary)] tabular-nums ml-3">{money(p.amount, currency)}</span>
              </div>
            ))
          ) : (
            <div className="text-[color:var(--text-muted)]">
              Tax{invoice.taxCode ? ` (${invoice.taxCode})` : ''}{' '}
              <span className="text-[color:var(--text-primary)] tabular-nums ml-3">{money(invoice.taxTotal, currency)}</span>
            </div>
          )}
          {invoice.lines?.some((l) => l.taxInclusive) && (
            <p className="text-[11px] text-[color:var(--text-muted)]">Prices include tax; the subtotal is the amount before tax.</p>
          )}
          <div className="font-semibold text-base">
            Total <span className="tabular-nums ml-3">{money(invoice.total, currency)}</span>
          </div>
          {(invoice.amountPaid ?? 0) > 0 && (
            <>
              <div className="text-emerald-600 dark:text-emerald-400">
                Paid <span className="tabular-nums ml-3">{money(invoice.amountPaid, currency)}</span>
              </div>
              <div className="font-semibold">
                Balance due <span className="tabular-nums ml-3">{money(balance, currency)}</span>
              </div>
            </>
          )}
        </div>
      </section>

      <InvoiceReminders invoice={invoice} token={token} canManage={canManage} onChanged={(patch) => setInvoice({ ...invoice, ...patch })} />

      {id && (
        <InvoicePayments invoiceId={id} currency={currency} token={token} canManage={canManage} reloadKey={paymentsKey} onChanged={load} />
      )}

      {id && <RecordLinksPanel type="invoice" id={id} />}

      {invoice.notes?.trim() && (
        <section className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5">
          <h2 className="text-sm font-semibold mb-2">Notes / payment instructions</h2>
          <p className="text-sm text-[color:var(--text-muted)] whitespace-pre-wrap">{invoice.notes}</p>
        </section>
      )}

      {payOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <form onSubmit={recordPayment} className="w-full max-w-sm rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-6 space-y-3">
            <h2 className="text-lg font-semibold">Record payment</h2>
            <p className="text-[13px] text-[color:var(--text-muted)]">
              Total {money(invoice.total, currency)} · paid {money(invoice.amountPaid ?? 0, currency)}
            </p>
            <label className="block text-xs text-[color:var(--text-muted)]">
              Amount received
              <input
                type="number"
                min={0}
                step="0.01"
                className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
                value={payAmount}
                onChange={(e) => setPayAmount(Number(e.target.value))}
                autoFocus
              />
            </label>
            <div className="grid grid-cols-2 gap-2">
              <label className="block text-xs text-[color:var(--text-muted)]">
                Date received
                <input type="date" required className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm" value={payForm.date} onChange={(e) => setPayForm({ ...payForm, date: e.target.value })} />
              </label>
              <label className="block text-xs text-[color:var(--text-muted)]">
                Method
                <select className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm" value={payForm.method} onChange={(e) => setPayForm({ ...payForm, method: e.target.value as BillingPaymentMethod })}>
                  {(Object.keys(PAYMENT_METHOD_LABELS) as BillingPaymentMethod[]).map((m) => (
                    <option key={m} value={m}>
                      {PAYMENT_METHOD_LABELS[m]}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <label className="block text-xs text-[color:var(--text-muted)]">
              Reference (transaction id, cheque number)
              <input className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm" value={payForm.reference} onChange={(e) => setPayForm({ ...payForm, reference: e.target.value })} />
            </label>
            <div className="grid grid-cols-2 gap-2">
              <label className="block text-xs text-[color:var(--text-muted)]">
                Bank or gateway fees
                <input type="number" min={0} step="0.01" className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm" value={payForm.fees} onChange={(e) => setPayForm({ ...payForm, fees: Number(e.target.value) })} />
              </label>
              <label className="block text-xs text-[color:var(--text-muted)]">
                Tax withheld (TDS)
                <input type="number" min={0} step="0.01" className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm" value={payForm.taxWithheld} onChange={(e) => setPayForm({ ...payForm, taxWithheld: Number(e.target.value) })} />
              </label>
            </div>
            <p className="text-[11px] text-[color:var(--text-muted)]">
              Outstanding: {money(balance, currency)}. Enter what the customer paid, including fees and tax withheld. Paying the full balance marks the invoice paid; anything more is kept as the customer's credit.
            </p>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" className="px-3 py-2 text-sm rounded-lg border border-[color:var(--border-subtle)]" onClick={() => setPayOpen(false)}>
                Cancel
              </button>
              <button type="submit" className="btn-primary px-4 py-2 rounded-lg text-sm" disabled={payAmount <= 0 || actionBusy}>
                Record payment
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
