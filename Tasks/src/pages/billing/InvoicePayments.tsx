import { useEffect, useState, type FormEvent } from 'react';
import { money } from '../../components/moduleFormat';
import { billingApi, type BillingPayment } from '../../lib/api';

export const PAYMENT_METHOD_LABELS: Record<BillingPayment['method'], string> = {
  bank_transfer: 'Bank transfer',
  card: 'Card',
  cash: 'Cash',
  cheque: 'Cheque',
  upi: 'UPI',
  gateway: 'Online payment',
  other: 'Other',
};

const STATUS_LABELS: Record<BillingPayment['status'], string> = { recorded: 'Recorded', reversed: 'Reversed', refunded: 'Refunded' };

const inputCls = 'mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-1.5 text-sm';

function invoiceRef(ref: BillingPayment['allocations'][number]['invoiceId']) {
  return typeof ref === 'string' ? { _id: ref, number: '' } : ref;
}

/**
 * The payments recorded against one invoice (AUT-150): when, how, the reference, fees and tax withheld, and any credit
 * left over. People who manage invoices can reverse a payment recorded by mistake, or refund money to the customer.
 */
export default function InvoicePayments({
  invoiceId,
  currency,
  token,
  canManage,
  reloadKey,
  onChanged,
}: {
  invoiceId: string;
  currency: string;
  token: string | null;
  canManage: boolean;
  reloadKey?: number;
  onChanged: () => void;
}) {
  const [rows, setRows] = useState<BillingPayment[] | null>(null);
  const [error, setError] = useState('');
  const [acting, setActing] = useState<{ id: string; kind: 'reverse' | 'refund' } | null>(null);
  const [reason, setReason] = useState('');
  const [refundAmount, setRefundAmount] = useState(0);
  const [busy, setBusy] = useState(false);

  const load = () => {
    if (!token) return;
    billingApi.invoicePayments(invoiceId, token).then((res) => {
      if (res.success && res.data) setRows(res.data as BillingPayment[]);
      else setError((res as { message?: string }).message ?? 'Could not load payments');
    });
  };

  useEffect(load, [token, invoiceId, reloadKey]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!token || !acting || !reason.trim()) return;
    setBusy(true);
    setError('');
    const res =
      acting.kind === 'reverse'
        ? await billingApi.reversePayment(acting.id, { reason: reason.trim() }, token)
        : await billingApi.refundPayment(acting.id, { amount: refundAmount, reason: reason.trim() }, token);
    setBusy(false);
    if (!res.success) {
      setError((res as { message?: string }).message ?? 'Could not save');
      return;
    }
    setActing(null);
    setReason('');
    load();
    onChanged();
  }

  if (rows === null && !error) return null;
  if (rows && rows.length === 0) return null;

  return (
    <section className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-3" aria-label="Payments">
      <h2 className="text-sm font-semibold">Payments</h2>
      {error && <p className="text-sm text-red-600">{error}</p>}
      <ul className="divide-y divide-[color:var(--border-subtle)]">
        {(rows ?? []).map((p) => {
          const here = p.allocations.find((a) => invoiceRef(a.invoiceId)._id === invoiceId);
          const others = p.allocations.filter((a) => invoiceRef(a.invoiceId)._id !== invoiceId);
          const refundable = Math.round((p.amount - p.refundedAmount) * 100) / 100;
          return (
            <li key={p._id} className="py-3 text-sm space-y-1">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <span className="font-medium">{new Date(p.date).toLocaleDateString()}</span>
                  <span className="text-[color:var(--text-muted)]">
                    {' · '}
                    {PAYMENT_METHOD_LABELS[p.method] ?? p.method}
                    {p.reference ? ` · ${p.reference}` : ''}
                  </span>
                  {p.status !== 'recorded' && (
                    <span className="ml-2 rounded-full bg-[color:var(--bg-page)] px-2 py-0.5 text-[11px] text-[color:var(--text-muted)]">{STATUS_LABELS[p.status]}</span>
                  )}
                </div>
                <div className="tabular-nums">
                  {money(here ? here.amount - (here.returned ?? 0) : 0, currency)} on this invoice
                  {p.amount !== (here?.amount ?? 0) && <span className="text-[color:var(--text-muted)]"> of {money(p.amount, p.currency)}</span>}
                </div>
              </div>
              {(p.fees > 0 || p.taxWithheld > 0 || p.unappliedAmount > 0 || others.length > 0 || p.refundedAmount > 0) && (
                <p className="text-[12px] text-[color:var(--text-muted)]">
                  {[
                    p.fees > 0 ? `Fees ${money(p.fees, p.currency)}` : '',
                    p.taxWithheld > 0 ? `Tax withheld ${money(p.taxWithheld, p.currency)}` : '',
                    others.length ? `Also paid ${others.map((a) => invoiceRef(a.invoiceId).number || 'another invoice').join(', ')}` : '',
                    p.unappliedAmount > 0 ? `${money(p.unappliedAmount, p.currency)} kept as customer credit` : '',
                    p.refundedAmount > 0 ? `${money(p.refundedAmount, p.currency)} refunded` : '',
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
              )}
              {p.status === 'reversed' && p.reverseReason && <p className="text-[12px] text-[color:var(--text-muted)]">Reversed: {p.reverseReason}</p>}
              {canManage && p.status === 'recorded' && acting?.id !== p._id && (
                <div className="flex gap-2 pt-1">
                  {p.refundedAmount === 0 && (
                    <button type="button" className="text-xs underline text-[color:var(--text-muted)]" onClick={() => { setActing({ id: p._id, kind: 'reverse' }); setReason(''); }}>
                      Reverse
                    </button>
                  )}
                  <button
                    type="button"
                    className="text-xs underline text-[color:var(--text-muted)]"
                    onClick={() => {
                      setActing({ id: p._id, kind: 'refund' });
                      setReason('');
                      setRefundAmount(refundable);
                    }}
                  >
                    Refund
                  </button>
                </div>
              )}
              {acting?.id === p._id && (
                <form onSubmit={submit} className="mt-2 space-y-2 rounded-lg border border-[color:var(--border-subtle)] p-3">
                  <p className="text-[12px] text-[color:var(--text-muted)]">
                    {acting.kind === 'reverse'
                      ? 'Reversing takes this payment off every invoice it paid and posts a reversing entry in the books.'
                      : 'A refund comes out of unused credit first, then off the invoices it paid, which reopen.'}
                  </p>
                  {acting.kind === 'refund' && (
                    <label className="block text-xs text-[color:var(--text-muted)]">
                      Amount to refund
                      <input type="number" min={0} max={refundable} step="0.01" className={inputCls} value={refundAmount} onChange={(e) => setRefundAmount(Number(e.target.value))} />
                    </label>
                  )}
                  <label className="block text-xs text-[color:var(--text-muted)]">
                    Reason
                    <input className={inputCls} value={reason} onChange={(e) => setReason(e.target.value)} placeholder={acting.kind === 'reverse' ? 'For example, the cheque bounced' : 'For example, the customer paid twice'} />
                  </label>
                  <div className="flex justify-end gap-2">
                    <button type="button" className="px-3 py-1.5 text-sm rounded-lg border border-[color:var(--border-subtle)]" onClick={() => setActing(null)}>
                      Cancel
                    </button>
                    <button
                      type="submit"
                      className="btn-primary px-3 py-1.5 rounded-lg text-sm"
                      disabled={busy || !reason.trim() || (acting.kind === 'refund' && !(refundAmount > 0 && refundAmount <= refundable))}
                    >
                      {acting.kind === 'reverse' ? 'Reverse payment' : 'Refund'}
                    </button>
                  </div>
                </form>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
