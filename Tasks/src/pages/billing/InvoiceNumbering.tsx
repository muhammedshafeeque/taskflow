import { useEffect, useState, type FormEvent } from 'react';
import { billingApi, type BillingSettings } from '../../lib/api';

/** Invoice numbering: prefix, digits and when numbering restarts (AUT-148). */
export function InvoiceNumbering({ token }: { token: string | null }) {
  const [open, setOpen] = useState(false);
  const [settings, setSettings] = useState<BillingSettings | null>(null);
  const [form, setForm] = useState({ prefix: 'INV-', padding: 4, year: 'calendar' as BillingSettings['invoiceNumberYear'] });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  const apply = (s: BillingSettings) => {
    setSettings(s);
    setForm({ prefix: s.invoiceNumberPrefix, padding: s.invoiceNumberPadding, year: s.invoiceNumberYear });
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
    const res = await billingApi.saveNumbering(
      { invoiceNumberPrefix: form.prefix.trim(), invoiceNumberPadding: Number(form.padding), invoiceNumberYear: form.year },
      token
    );
    setBusy(false);
    if (res.success && res.data) {
      apply(res.data as BillingSettings);
      setMsg('Saved. Invoices already issued keep their numbers.');
    } else setMsg((res as { message?: string }).message ?? 'Could not save');
  }

  if (!settings) return null;
  return (
    <div className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p>
          <span className="text-[color:var(--text-muted)]">Invoice numbers look like </span>
          <span className="font-mono">{settings.invoiceNumberExample}</span>
        </p>
        <button type="button" className="text-xs text-[color:var(--accent)] hover:underline" onClick={() => setOpen((o) => !o)}>
          {open ? 'Close' : 'Change numbering'}
        </button>
      </div>
      {open && (
        <form onSubmit={save} className="mt-3 flex flex-wrap items-end gap-3">
          <label className="space-y-1">
            <span className="block text-[11px] text-[color:var(--text-muted)]">Prefix</span>
            <input
              className="w-28 rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-2 py-1"
              value={form.prefix}
              maxLength={20}
              onChange={(e) => setForm((f) => ({ ...f, prefix: e.target.value }))}
            />
          </label>
          <label className="space-y-1">
            <span className="block text-[11px] text-[color:var(--text-muted)]">Digits</span>
            <input
              type="number"
              min={1}
              max={10}
              className="w-20 rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-2 py-1"
              value={form.padding}
              onChange={(e) => setForm((f) => ({ ...f, padding: Number(e.target.value) }))}
            />
          </label>
          <label className="space-y-1">
            <span className="block text-[11px] text-[color:var(--text-muted)]">Start again from 1</span>
            <select
              className="rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-2 py-1"
              value={form.year}
              onChange={(e) => setForm((f) => ({ ...f, year: e.target.value as BillingSettings['invoiceNumberYear'] }))}
            >
              <option value="calendar">Each calendar year (INV-2026-0001)</option>
              <option value="financial">Each financial year (INV-2026-27-0001)</option>
              <option value="none">Never (INV-0001)</option>
            </select>
          </label>
          <button type="submit" disabled={busy} className="btn-primary px-3 py-1.5 rounded-lg text-sm">
            Save
          </button>
          <p className="w-full text-[11px] text-[color:var(--text-muted)]">
            The year follows the workspace time zone, and the financial year follows the start month in Accounts settings. Numbers are never reused, even after a draft is deleted.
          </p>
        </form>
      )}
      {msg && <p className="mt-2 text-[11px] text-[color:var(--text-muted)]">{msg}</p>}
    </div>
  );
}
