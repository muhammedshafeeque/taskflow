import { useEffect, useState, type FormEvent } from 'react';
import { billingApi, type BillingSettings } from '../../lib/api';

const termsLabel = (days: number) => (days === 0 ? 'due on receipt' : `due in ${days} day${days === 1 ? '' : 's'}`);

/** Default payment terms and automatic subscription invoicing for the workspace (AUT-151). */
export function InvoicingSettings({ token }: { token: string | null }) {
  const [open, setOpen] = useState(false);
  const [settings, setSettings] = useState<BillingSettings | null>(null);
  const [form, setForm] = useState({ days: 30, autoInvoice: false, mode: 'draft' as BillingSettings['autoInvoiceMode'], notice: 30 });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  const apply = (s: BillingSettings) => {
    setSettings(s);
    setForm({ days: s.defaultPaymentTermsDays ?? 30, autoInvoice: Boolean(s.autoInvoice), mode: s.autoInvoiceMode ?? 'draft', notice: s.renewalNoticeDays ?? 30 });
  };

  useEffect(() => {
    if (!token) return;
    billingApi.settings(token).then((res) => {
      if (res.success && res.data) apply(res.data as BillingSettings);
    });
  }, [token]);

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!token) return;
    setBusy(true);
    setMsg('');
    const res = await billingApi.saveInvoicing(
      { defaultPaymentTermsDays: Number(form.days), autoInvoice: form.autoInvoice, autoInvoiceMode: form.mode, renewalNoticeDays: Number(form.notice) },
      token
    );
    setBusy(false);
    if (res.success && res.data) {
      apply(res.data as BillingSettings);
      setMsg('Saved. New invoices use these settings; invoices already made keep their due dates.');
    } else setMsg((res as { message?: string }).message ?? 'Could not save');
  }

  if (!settings) return null;
  const autoText = settings.autoInvoiceBlockedByServer
    ? 'automatic invoicing is switched off on this server'
    : settings.autoInvoice
      ? settings.autoInvoiceMode === 'send'
        ? 'subscription invoices are made and emailed automatically'
        : 'subscription invoices are made automatically as drafts'
      : 'subscription invoices are made by hand';
  return (
    <div className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p>
          <span className="text-[color:var(--text-muted)]">Invoices are </span>
          {termsLabel(settings.defaultPaymentTermsDays)}
          <span className="text-[color:var(--text-muted)]"> unless they set their own terms, and </span>
          {autoText}.
        </p>
        <button type="button" className="text-xs text-[color:var(--accent)] hover:underline" onClick={() => setOpen((o) => !o)}>
          {open ? 'Close' : 'Change'}
        </button>
      </div>
      {open && (
        <form onSubmit={save} className="mt-3 flex flex-wrap items-end gap-3">
          <label className="space-y-1">
            <span className="block text-[11px] text-[color:var(--text-muted)]">Payment terms (days)</span>
            <input
              type="number"
              min={0}
              max={365}
              className="w-24 rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-2 py-1"
              value={form.days}
              onChange={(e) => setForm((f) => ({ ...f, days: Number(e.target.value) }))}
            />
          </label>
          <label className="flex items-center gap-2 pb-1">
            <input
              type="checkbox"
              checked={form.autoInvoice}
              disabled={settings.autoInvoiceBlockedByServer}
              onChange={(e) => setForm((f) => ({ ...f, autoInvoice: e.target.checked }))}
            />
            <span>Make subscription invoices automatically on their billing date</span>
          </label>
          <label className="space-y-1">
            <span className="block text-[11px] text-[color:var(--text-muted)]">Automatic invoices are</span>
            <select
              className="rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-2 py-1"
              value={form.mode}
              disabled={!form.autoInvoice}
              onChange={(e) => setForm((f) => ({ ...f, mode: e.target.value as BillingSettings['autoInvoiceMode'] }))}
            >
              <option value="draft">Left as drafts to review</option>
              <option value="send">Emailed to the customer</option>
            </select>
          </label>
          <label className="space-y-1">
            <span className="block text-[11px] text-[color:var(--text-muted)]">Renewal and end notices (days ahead, 0 for none)</span>
            <input
              type="number"
              min={0}
              max={365}
              className="w-24 rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-2 py-1"
              value={form.notice}
              onChange={(e) => setForm((f) => ({ ...f, notice: Number(e.target.value) }))}
            />
          </label>
          <button type="submit" disabled={busy} className="btn-primary px-3 py-1.5 rounded-lg text-sm">
            Save
          </button>
          <p className="w-full text-[11px] text-[color:var(--text-muted)]">
            The account owner is told before a quarterly or annual subscription renews and before any subscription ends. Emailed invoices go to the contact email of the customer's portal company. An invoice that needs approval, has no tax rule chosen, or has no
            contact email stays a draft, and you are told why.
          </p>
        </form>
      )}
      {msg && <p className="mt-2 text-[11px] text-[color:var(--text-muted)]">{msg}</p>}
    </div>
  );
}
