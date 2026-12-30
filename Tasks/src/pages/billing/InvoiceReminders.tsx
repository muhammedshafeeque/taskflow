import { useState } from 'react';
import { billingApi, type BillingInvoice } from '../../lib/api';
import { whenLabel } from './reminderLabels';

/** Payment reminders sent for this invoice, and pausing them, for example while a dispute is open (AUT-154). */
export default function InvoiceReminders({ invoice, token, canManage, onChanged }: { invoice: BillingInvoice; token: string | null; canManage: boolean; onChanged: (patch: Partial<BillingInvoice>) => void }) {
  const [pausing, setPausing] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const sent = invoice.remindersSent ?? [];
  const open = invoice.status === 'sent' || invoice.status === 'overdue';
  if (!sent.length && !invoice.remindersPaused && !(canManage && open)) return null;

  async function sendNow() {
    if (!token) return;
    setBusy(true);
    setError('');
    setNote('');
    const res = await billingApi.sendInvoiceReminder(invoice._id, token);
    setBusy(false);
    if (!res.success || !res.data) return setError((res as { message?: string }).message ?? 'Could not send the reminder');
    const last = res.data.remindersSent[res.data.remindersSent.length - 1];
    setNote(last ? `Reminder sent to ${last.to}${last.cc?.length ? `, with a copy to ${last.cc.join(', ')}` : ''}.` : 'Reminder sent.');
    onChanged({ remindersPaused: res.data.remindersPaused, remindersSent: res.data.remindersSent });
  }

  async function set(paused: boolean) {
    if (!token) return;
    setBusy(true);
    setError('');
    const res = await billingApi.setInvoiceReminders(invoice._id, { paused, reason: paused ? reason.trim() : undefined }, token);
    setBusy(false);
    if (!res.success || !res.data) return setError((res as { message?: string }).message ?? 'Could not save');
    setPausing(false);
    setReason('');
    onChanged({ remindersPaused: res.data.remindersPaused, remindersSent: res.data.remindersSent });
  }

  return (
    <section className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-2" aria-label="Payment reminders">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Payment reminders</h2>
        {canManage && open && !invoice.remindersPaused && !pausing && (
          <span className="flex gap-3">
            <button type="button" disabled={busy} className="text-xs underline text-[color:var(--accent)]" onClick={() => void sendNow()}>
              Send reminder now
            </button>
            <button type="button" className="text-xs underline text-[color:var(--text-muted)]" onClick={() => setPausing(true)}>
              Pause reminders
            </button>
          </span>
        )}
        {canManage && invoice.remindersPaused && (
          <button type="button" disabled={busy} className="text-xs underline text-[color:var(--text-muted)]" onClick={() => void set(false)}>
            Resume reminders
          </button>
        )}
      </div>
      {invoice.remindersPaused && <p className="text-[12px] text-[color:var(--text-muted)]">Paused: {invoice.remindersPaused.reason}</p>}
      {pausing && (
        <div className="flex flex-wrap items-center gap-2">
          <input
            className="flex-1 rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-2 py-1 text-sm"
            placeholder="Why, for example the customer disputes a line"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
          <button type="button" disabled={busy || !reason.trim()} className="btn-primary px-3 py-1.5 rounded-lg text-sm" onClick={() => void set(true)}>
            Pause
          </button>
          <button type="button" className="text-xs underline" onClick={() => setPausing(false)}>
            Cancel
          </button>
        </div>
      )}
      {error && <p className="text-sm text-red-600">{error}</p>}
      {note && <p className="text-[12px] text-green-700">{note}</p>}
      {sent.length > 0 ? (
        <ul className="text-sm space-y-1">
          {sent.map((r) => (
            <li key={`${r.offsetDays}-${r.sentAt}-${r.manual ? 'm' : 'a'}`}>
              {new Date(r.sentAt).toLocaleDateString()}{' '}
              <span className="text-[color:var(--text-muted)]">
                · {whenLabel(r.offsetDays)} · to {r.to}
                {r.cc?.length ? `, copy to ${r.cc.join(', ')}` : ''}
                {r.manual ? ' · sent by hand' : ''}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-[12px] text-[color:var(--text-muted)]">No reminders sent yet.</p>
      )}
    </section>
  );
}
