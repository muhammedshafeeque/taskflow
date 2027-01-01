import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { money } from '../../components/moduleFormat';
import { billingApi, type BillingInvoice, type BillingPayment, type BillingPaymentMethod } from '../../lib/api';
import { PAYMENT_METHOD_LABELS } from './paymentMethodLabels';
import { fillOldestFirst, openAmount, payableInvoices } from './accountPayments';

const inputCls = 'mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-1.5 text-sm';
const r2 = (n: number) => Math.round(n * 100) / 100;
const sum = (alloc: Record<string, number>) => r2(Object.values(alloc).reduce((s, n) => s + (Number(n) || 0), 0));
const toList = (alloc: Record<string, number>) =>
  Object.entries(alloc)
    .filter(([, n]) => Number(n) > 0)
    .map(([invoiceId, n]) => ({ invoiceId, amount: r2(Number(n)) }));

function InvoiceAmounts({ invoices, alloc, onChange }: { invoices: BillingInvoice[]; alloc: Record<string, number>; onChange: (next: Record<string, number>) => void }) {
  if (!invoices.length) return <p className="text-[12px] text-[color:var(--text-muted)]">No open invoices in this currency. The whole amount is kept as credit.</p>;
  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="text-left text-[11px] uppercase tracking-wide text-[color:var(--text-muted)]">
          <th className="py-1 font-normal">Invoice</th>
          <th className="py-1 font-normal">Due</th>
          <th className="py-1 font-normal text-right">Open</th>
          <th className="py-1 font-normal text-right w-32">Pay</th>
        </tr>
      </thead>
      <tbody>
        {invoices.map((inv) => (
          <tr key={inv._id} className="border-t border-[color:var(--border-subtle)]">
            <td className="py-1">{inv.number}</td>
            <td className="py-1 text-[color:var(--text-muted)]">{inv.dueDate ? new Date(inv.dueDate).toLocaleDateString() : ''}</td>
            <td className="py-1 text-right tabular-nums">{money(openAmount(inv), inv.currency)}</td>
            <td className="py-1 text-right">
              <input
                aria-label={`Amount for ${inv.number}`}
                type="number"
                min={0}
                max={openAmount(inv)}
                step="0.01"
                className="w-28 rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-2 py-1 text-sm text-right"
                value={alloc[inv._id] ?? ''}
                onChange={(e) => onChange({ ...alloc, [inv._id]: e.target.value === '' ? 0 : Number(e.target.value) })}
              />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/**
 * A customer's payments on their account page (AUT-311): unused credit by currency, with a way to put it on open
 * invoices, and one payment recorded across several open invoices, the rest kept as credit (or the whole amount on
 * account, with no invoice). Uses the payment register from AUT-150.
 */
export default function AccountPayments({
  accountId,
  token,
  canManage,
  defaultCurrency,
  onChanged,
}: {
  accountId: string;
  token: string | null;
  canManage: boolean;
  defaultCurrency?: string | null;
  onChanged?: () => void;
}) {
  const [credit, setCredit] = useState<{ currency: string; credit: number; payments: number }[]>([]);
  const [creditPayments, setCreditPayments] = useState<BillingPayment[]>([]);
  const [invoices, setInvoices] = useState<BillingInvoice[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState('');
  // Applying one payment's credit.
  const [applying, setApplying] = useState<BillingPayment | null>(null);
  const [applyAlloc, setApplyAlloc] = useState<Record<string, number>>({});
  // Recording a new payment.
  const [recording, setRecording] = useState(false);
  const [form, setForm] = useState({ amount: 0, currency: '', date: new Date().toISOString().slice(0, 10), method: 'bank_transfer' as BillingPaymentMethod, reference: '' });
  const [payAlloc, setPayAlloc] = useState<Record<string, number>>({});

  const load = useCallback(() => {
    if (!token) return;
    void Promise.all([
      billingApi.customerCredit(accountId, token),
      billingApi.listPayments({ accountId, withCredit: true }, token),
      billingApi.listInvoices(token, { accountId, limit: 100 }),
    ]).then(([c, p, inv]) => {
      if (c.success && c.data) setCredit(c.data as { currency: string; credit: number; payments: number }[]);
      if (p.success && p.data) setCreditPayments((p.data as BillingPayment[]).filter((x) => x.status === 'recorded' && x.unappliedAmount > 0));
      if (inv.success && inv.data) setInvoices(inv.data.data ?? []);
      const failed = [c, p, inv].find((r) => !r.success) as { message?: string } | undefined;
      if (failed) setError(failed.message ?? 'Could not load payments');
    });
  }, [accountId, token]);

  useEffect(load, [load]);

  const currencies = useMemo(() => {
    const set = new Set(payableInvoices(invoices).map((i) => i.currency));
    if (defaultCurrency) set.add(defaultCurrency);
    return [...set];
  }, [invoices, defaultCurrency]);

  const payCurrency = form.currency || currencies[0] || 'USD';
  const payInvoices = payableInvoices(invoices, payCurrency);
  const applyInvoices = applying ? payableInvoices(invoices, applying.currency) : [];

  function startApply(p: BillingPayment) {
    setRecording(false);
    setApplying(p);
    setApplyAlloc(fillOldestFirst(p.unappliedAmount, payableInvoices(invoices, p.currency)));
    setError('');
    setDone('');
  }

  function startRecord() {
    setApplying(null);
    setRecording(true);
    setForm((f) => ({ ...f, amount: 0, currency: payCurrency, reference: '' }));
    setPayAlloc({});
    setError('');
    setDone('');
  }

  const after = (message: string) => {
    setDone(message);
    setApplying(null);
    setRecording(false);
    load();
    onChanged?.();
  };

  async function submitApply(e: FormEvent) {
    e.preventDefault();
    if (!token || !applying) return;
    setBusy(true);
    setError('');
    const res = await billingApi.applyPaymentCredit(applying._id, toList(applyAlloc), token);
    setBusy(false);
    if (!res.success) return setError((res as { message?: string }).message ?? 'Could not apply the credit');
    after(`${money(sum(applyAlloc), applying.currency)} of credit put on invoices.`);
  }

  async function submitPayment(e: FormEvent) {
    e.preventDefault();
    if (!token) return;
    setBusy(true);
    setError('');
    const res = await billingApi.createPayment(
      { accountId, amount: r2(form.amount), currency: payCurrency, date: form.date, method: form.method, reference: form.reference.trim() || undefined, allocations: toList(payAlloc) },
      token
    );
    setBusy(false);
    if (!res.success) return setError((res as { message?: string }).message ?? 'Could not record the payment');
    const rest = r2(form.amount - sum(payAlloc));
    after(`Payment of ${money(form.amount, payCurrency)} recorded${rest > 0 ? `, ${money(rest, payCurrency)} kept as credit` : ''}.`);
  }

  const applyTotal = sum(applyAlloc);
  const applyOk = !!applying && applyTotal > 0 && applyTotal <= applying.unappliedAmount + 0.001 && applyInvoices.every((i) => (applyAlloc[i._id] ?? 0) <= openAmount(i) + 0.001);
  const payTotal = sum(payAlloc);
  const payOk = form.amount > 0 && payTotal <= form.amount + 0.001 && payInvoices.every((i) => (payAlloc[i._id] ?? 0) <= openAmount(i) + 0.001);

  return (
    <section className="rounded-2xl border border-[color:var(--border-subtle)] p-5 space-y-3" aria-label="Payments and credit">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-medium">Payments and credit</h2>
        {canManage && !recording && (
          <button type="button" className="text-xs rounded-lg border border-[color:var(--border-subtle)] px-2.5 py-1" onClick={startRecord}>
            Record payment
          </button>
        )}
      </div>
      {error && <p className="text-sm text-red-600">{error}</p>}
      {done && <p className="text-sm text-green-700">{done}</p>}

      <div>
        <p className="text-[11px] uppercase tracking-wide text-[color:var(--text-muted)]">Unused credit</p>
        {credit.length === 0 ? (
          <p className="text-sm text-[color:var(--text-muted)]">No unused credit.</p>
        ) : (
          <ul className="text-sm space-y-0.5">
            {credit.map((c) => (
              <li key={c.currency} className="flex justify-between">
                <span>{c.currency}</span>
                <span className="tabular-nums font-medium">
                  {money(c.credit, c.currency)}
                  <span className="font-normal text-[color:var(--text-muted)]"> from {c.payments} payment{c.payments === 1 ? '' : 's'}</span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {creditPayments.length > 0 && (
        <ul className="divide-y divide-[color:var(--border-subtle)] text-sm">
          {creditPayments.map((p) => (
            <li key={p._id} className="py-2 flex flex-wrap items-center justify-between gap-2">
              <span>
                {new Date(p.date).toLocaleDateString()}
                <span className="text-[color:var(--text-muted)]">
                  {' · '}
                  {PAYMENT_METHOD_LABELS[p.method] ?? p.method}
                  {p.reference ? ` · ${p.reference}` : ''}
                </span>
              </span>
              <span className="flex items-center gap-3">
                <span className="tabular-nums">{money(p.unappliedAmount, p.currency)} unused</span>
                {canManage && applying?._id !== p._id && payableInvoices(invoices, p.currency).length > 0 && (
                  <button type="button" className="text-xs underline text-[color:var(--accent)]" onClick={() => startApply(p)}>
                    Apply to invoices
                  </button>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}

      {applying && (
        <form onSubmit={submitApply} className="space-y-2 rounded-lg border border-[color:var(--border-subtle)] p-3" aria-label="Apply credit">
          <p className="text-[12px] text-[color:var(--text-muted)]">
            Put up to {money(applying.unappliedAmount, applying.currency)} of this payment on open invoices. The oldest due are filled first; change the amounts as you need.
          </p>
          <InvoiceAmounts invoices={applyInvoices} alloc={applyAlloc} onChange={setApplyAlloc} />
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12px] text-[color:var(--text-muted)]">
              Applying {money(applyTotal, applying.currency)}
              {applyTotal > applying.unappliedAmount + 0.001 ? ', more than the credit' : ''}
            </span>
            <span className="flex gap-2">
              <button type="button" className="px-3 py-1.5 text-sm rounded-lg border border-[color:var(--border-subtle)]" onClick={() => setApplying(null)}>
                Cancel
              </button>
              <button type="submit" className="btn-primary px-3 py-1.5 rounded-lg text-sm" disabled={busy || !applyOk}>
                Apply credit
              </button>
            </span>
          </div>
        </form>
      )}

      {recording && (
        <form onSubmit={submitPayment} className="space-y-2 rounded-lg border border-[color:var(--border-subtle)] p-3" aria-label="Record payment">
          <p className="text-[12px] text-[color:var(--text-muted)]">One payment from this customer, spread over their open invoices. What isn't put on an invoice is kept as their credit.</p>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <label className="block text-xs text-[color:var(--text-muted)]">
              Amount
              <input
                type="number"
                min={0}
                step="0.01"
                className={inputCls}
                value={form.amount || ''}
                onChange={(e) => {
                  const amount = Number(e.target.value) || 0;
                  setForm({ ...form, amount });
                  setPayAlloc(fillOldestFirst(amount, payInvoices));
                }}
              />
            </label>
            <label className="block text-xs text-[color:var(--text-muted)]">
              Currency
              <select
                className={inputCls}
                value={payCurrency}
                onChange={(e) => {
                  setForm({ ...form, currency: e.target.value });
                  setPayAlloc(fillOldestFirst(form.amount, payableInvoices(invoices, e.target.value)));
                }}
              >
                {(currencies.length ? currencies : ['USD']).map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </label>
            <label className="block text-xs text-[color:var(--text-muted)]">
              Date
              <input type="date" className={inputCls} value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} />
            </label>
            <label className="block text-xs text-[color:var(--text-muted)]">
              Method
              <select className={inputCls} value={form.method} onChange={(e) => setForm({ ...form, method: e.target.value as BillingPaymentMethod })}>
                {Object.entries(PAYMENT_METHOD_LABELS)
                  .filter(([k]) => k !== 'gateway')
                  .map(([k, label]) => (
                    <option key={k} value={k}>
                      {label}
                    </option>
                  ))}
              </select>
            </label>
          </div>
          <label className="block text-xs text-[color:var(--text-muted)]">
            Reference
            <input className={inputCls} value={form.reference} onChange={(e) => setForm({ ...form, reference: e.target.value })} placeholder="For example, the bank transfer number" />
          </label>
          <InvoiceAmounts invoices={payInvoices} alloc={payAlloc} onChange={setPayAlloc} />
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12px] text-[color:var(--text-muted)]">
              {payTotal > form.amount + 0.001
                ? 'The invoices add up to more than the payment.'
                : `On invoices ${money(payTotal, payCurrency)}, kept as credit ${money(r2(form.amount - payTotal), payCurrency)}`}
            </span>
            <span className="flex gap-2">
              <button type="button" className="px-3 py-1.5 text-sm rounded-lg border border-[color:var(--border-subtle)]" onClick={() => setRecording(false)}>
                Cancel
              </button>
              <button type="submit" className="btn-primary px-3 py-1.5 rounded-lg text-sm" disabled={busy || !payOk}>
                Record payment
              </button>
            </span>
          </div>
        </form>
      )}

      <p className="text-[12px] text-[color:var(--text-muted)]">
        Refunds and reversals are on each invoice&apos;s payments. <Link to="/billing/invoices" className="underline">All invoices</Link>
      </p>
    </section>
  );
}
