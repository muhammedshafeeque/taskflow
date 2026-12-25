import { useState, type FormEvent } from 'react';
import { billingApi, type BillingSubscription, type BillingSubscriptionChange } from '../../lib/api';

const inputCls = 'mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm';

function money(n: number, currency: string) {
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: 2 }).format(n || 0);
  } catch {
    return `${(n || 0).toFixed(2)} ${currency}`;
  }
}

type Settle = 'next_invoice' | 'invoice_now' | 'none';

/** Change seats, price or plan mid-cycle and see what it settles for the current period (AUT-152). */
export function SubscriptionChange({ sub, token, onClose, onDone }: { sub: BillingSubscription; token: string; onClose: () => void; onDone: (msg: string) => void }) {
  const [form, setForm] = useState({
    seats: sub.seats,
    unitPrice: sub.unitPrice,
    amount: '',
    planCode: sub.planCode ?? '',
    effectiveDate: new Date().toISOString().slice(0, 10),
    prorate: 'next_invoice' as Settle,
  });
  const [preview, setPreview] = useState<BillingSubscriptionChange | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const body = (extra: Record<string, unknown> = {}) => ({
    seats: Number(form.seats),
    unitPrice: Number(form.unitPrice),
    ...(form.amount.trim() !== '' ? { amount: Number(form.amount) } : {}),
    ...(form.planCode !== (sub.planCode ?? '') ? { planCode: form.planCode } : {}),
    effectiveDate: form.effectiveDate,
    prorate: form.prorate,
    ...extra,
  });

  async function check() {
    setError('');
    const res = await billingApi.changeSubscription(sub._id, body({ preview: true }), token);
    if (res.success && res.data) setPreview(res.data);
    else setError(res.message ?? 'Could not work out the change');
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    const res = await billingApi.changeSubscription(sub._id, body(), token);
    setBusy(false);
    if (!res.success || !res.data) return setError(res.message ?? 'Could not save the change');
    const p = res.data.proration;
    onDone(
      !p
        ? 'Changed. The new price applies from the next invoice.'
        : res.data.settledOn === 'invoice_now'
          ? `Changed. Draft invoice ${res.data.invoice?.number ?? ''} for ${money(p.amount, sub.currency)} is ready to review.`
          : `Changed. ${p.amount > 0 ? 'A charge' : 'A credit'} of ${money(Math.abs(p.amount), sub.currency)} goes on the next invoice.`
    );
  }

  const set = (patch: Partial<typeof form>) => {
    setForm((f) => ({ ...f, ...patch }));
    setPreview(null);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <form onSubmit={save} className="w-full max-w-lg rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-6 space-y-3">
        <h2 className="text-lg font-semibold">Change {sub.name}</h2>
        <p className="text-xs text-[color:var(--text-muted)]">
          Now {sub.seats} seat{sub.seats === 1 ? '' : 's'} at {money(sub.unitPrice, sub.currency)}, {money(sub.amount, sub.currency)} {sub.billingCycle}, billed{' '}
          {sub.billingTiming === 'arrears' ? 'in arrears' : 'in advance'}.
        </p>
        <div className="grid grid-cols-3 gap-3">
          <label className="block text-xs text-[color:var(--text-muted)]">
            Seats
            <input type="number" min={1} className={inputCls} value={form.seats} onChange={(e) => set({ seats: Number(e.target.value) })} />
          </label>
          <label className="block text-xs text-[color:var(--text-muted)]">
            Unit price
            <input type="number" min={0} step="0.01" className={inputCls} value={form.unitPrice} onChange={(e) => set({ unitPrice: Number(e.target.value) })} />
          </label>
          <label className="block text-xs text-[color:var(--text-muted)]">
            Or a set price
            <input type="number" min={0} step="0.01" className={inputCls} placeholder="Seats × price" value={form.amount} onChange={(e) => set({ amount: e.target.value })} />
          </label>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <label className="block text-xs text-[color:var(--text-muted)]">
            Plan code
            <input className={inputCls} value={form.planCode} onChange={(e) => set({ planCode: e.target.value })} />
          </label>
          <label className="block text-xs text-[color:var(--text-muted)]">
            From
            <input type="date" className={inputCls} value={form.effectiveDate} onChange={(e) => set({ effectiveDate: e.target.value })} required />
          </label>
        </div>
        <label className="block text-xs text-[color:var(--text-muted)]">
          For the rest of this period
          <select className={inputCls} value={form.prorate} onChange={(e) => set({ prorate: e.target.value as Settle })}>
            <option value="next_invoice">Add the difference to the next invoice</option>
            <option value="invoice_now">Invoice a charge now (a credit still goes on the next invoice)</option>
            <option value="none">Don't settle it; the new price starts with the next invoice</option>
          </select>
        </label>
        {preview && (
          <div className="rounded-lg border border-[color:var(--border-subtle)] p-3 text-sm">
            {preview.proration ? (
              <>
                <p className="font-medium">
                  {preview.proration.amount > 0 ? 'Charge' : 'Credit'} {money(Math.abs(preview.proration.amount), sub.currency)}{' '}
                  {preview.settledOn === 'invoice_now' ? 'on a draft invoice now' : 'on the next invoice'}
                </p>
                <p className="text-xs text-[color:var(--text-muted)]">{preview.proration.description}</p>
              </>
            ) : (
              <p className="text-[color:var(--text-muted)]">Nothing to settle. The new price, {money(preview.to.amount, sub.currency)}, applies from the next invoice.</p>
            )}
          </div>
        )}
        {error && <p className="text-sm text-red-500">{error}</p>}
        <div className="flex justify-end gap-2 pt-2">
          <button type="button" className="px-3 py-2 text-sm rounded-lg border border-[color:var(--border-subtle)]" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="px-3 py-2 text-sm rounded-lg border border-[color:var(--border-subtle)]" onClick={() => void check()}>
            Check
          </button>
          <button type="submit" disabled={busy} className="btn-primary px-4 py-2 rounded-lg text-sm">
            Save change
          </button>
        </div>
      </form>
    </div>
  );
}
