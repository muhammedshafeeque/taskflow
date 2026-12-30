import { useEffect, useState, type FormEvent } from 'react';
import { billingApi, type PaymentReminderSettings as Settings, type PaymentReminderStep } from '../../lib/api';
import { hourLabel, whenLabel } from './reminderLabels';


const field = 'mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-2 py-1 text-sm';

/**
 * Payment reminders to customers (AUT-154): on or off, and when each one goes with its own subject and text. Each
 * reminder goes to the account's billing email with the invoice PDF and the payment link.
 */
export function PaymentReminderSettings({ token }: { token: string | null }) {
  const [open, setOpen] = useState(false);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [steps, setSteps] = useState<PaymentReminderStep[]>([]);
  const [sendHour, setSendHour] = useState(9);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  const apply = (s: Settings) => {
    setSettings(s);
    setSteps(s.steps);
    setSendHour(s.sendHour ?? 9);
  };

  useEffect(() => {
    if (!token) return;
    billingApi.paymentReminders(token).then((res) => {
      if (res.success && res.data) apply(res.data);
    });
  }, [token]);

  if (!settings) return null;

  async function save(data: { enabled?: boolean; sendHour?: number; steps?: PaymentReminderStep[] }, done: string) {
    if (!token) return;
    setBusy(true);
    setMsg('');
    const res = await billingApi.savePaymentReminders(data, token);
    setBusy(false);
    if (res.success && res.data) {
      apply(res.data);
      setMsg(done);
    } else setMsg((res as { message?: string }).message ?? 'Could not save');
  }

  const setStep = (i: number, patch: Partial<PaymentReminderStep>) => setSteps((all) => all.map((s, j) => (j === i ? { ...s, ...patch } : s)));

  return (
    <div className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p>
          <span className="text-[color:var(--text-muted)]">Payment reminders to customers: </span>
          {settings.enabled ? `on, ${settings.steps.length} reminder${settings.steps.length === 1 ? '' : 's'}, sent from ${hourLabel(settings.sendHour ?? 9)} (${settings.timeZone})` : 'off'}
        </p>
        <div className="flex gap-3">
          <button
            type="button"
            disabled={busy}
            className="text-xs text-[color:var(--accent)] hover:underline"
            onClick={() => void save({ enabled: !settings.enabled }, settings.enabled ? 'Reminders are off.' : `Reminders are on. They go out from ${hourLabel(settings.sendHour ?? 9)} on each reminder's day.`)}
          >
            {settings.enabled ? 'Turn off' : 'Turn on'}
          </button>
          <button type="button" className="text-xs text-[color:var(--accent)] hover:underline" onClick={() => setOpen((o) => !o)}>
            {open ? 'Close' : 'Change reminders'}
          </button>
        </div>
      </div>
      {open && (
        <form
          className="mt-3 space-y-3"
          aria-label="Payment reminders"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            void save({ steps, sendHour }, 'Saved.');
          }}
        >
          <label className="block text-[11px] text-[color:var(--text-muted)]">
            Send at
            <select className={`${field} w-40`} value={sendHour} onChange={(e) => setSendHour(Number(e.target.value))}>
              {Array.from({ length: 24 }, (_, h) => (
                <option key={h} value={h}>
                  {hourLabel(h)}
                </option>
              ))}
            </select>
            <span className="ml-1">in {settings.timeZone}, the time zone in company settings</span>
          </label>
          {steps.map((s, i) => (
            <fieldset key={i} className="rounded-lg border border-[color:var(--border-subtle)] p-3 space-y-2">
              <legend className="px-1 text-[11px] text-[color:var(--text-muted)]">{whenLabel(s.offsetDays)}</legend>
              <div className="flex flex-wrap items-end gap-2">
                <label className="block text-[11px] text-[color:var(--text-muted)]">
                  Days from the due date
                  <input type="number" min={-60} max={180} className={`${field} w-24`} value={s.offsetDays} onChange={(e) => setStep(i, { offsetDays: Number(e.target.value) })} />
                </label>
                <label className="block flex-1 text-[11px] text-[color:var(--text-muted)]">
                  Subject
                  <input className={field} value={s.subject} maxLength={200} onChange={(e) => setStep(i, { subject: e.target.value })} />
                </label>
                <button type="button" className="text-[11px] underline text-[color:var(--text-muted)]" onClick={() => setSteps((all) => all.filter((_, j) => j !== i))}>
                  Remove
                </button>
              </div>
              <label className="block text-[11px] text-[color:var(--text-muted)]">
                Message
                <textarea className={field} rows={4} value={s.body} maxLength={3000} onChange={(e) => setStep(i, { body: e.target.value })} />
              </label>
              <div className="flex flex-wrap gap-4 text-[11px] text-[color:var(--text-muted)]">
                <label className="flex items-center gap-1.5">
                  <input type="checkbox" checked={Boolean(s.copyOwner)} onChange={(e) => setStep(i, { copyOwner: e.target.checked })} />
                  Copy the account owner
                </label>
                <label className="flex items-center gap-1.5">
                  <input type="checkbox" checked={Boolean(s.copyCc)} onChange={(e) => setStep(i, { copyCc: e.target.checked })} />
                  Copy the account&apos;s CC addresses
                </label>
              </div>
            </fieldset>
          ))}
          <div className="flex flex-wrap items-center gap-3">
            {steps.length < 8 && (
              <button
                type="button"
                className="text-xs underline"
                onClick={() => setSteps((all) => [...all, { offsetDays: (all[all.length - 1]?.offsetDays ?? 0) + 7, subject: 'Invoice {number} is overdue', body: 'Hi {customer},\n\nInvoice {number} for {balance} is {daysOverdue} days overdue.\n\n{company}' }])}
              >
                Add a reminder
              </button>
            )}
            <button type="submit" disabled={busy} className="btn-primary px-3 py-1.5 rounded-lg text-sm">
              Save
            </button>
          </div>
          <p className="text-[11px] text-[color:var(--text-muted)]">
            You can use {settings.placeholders.map((p) => `{${p}}`).join(', ')}. Use a minus for days before the due date. Each email has the invoice PDF and, when online payment is set up, a pay button.
          </p>
        </form>
      )}
      {msg && <p className="mt-2 text-[11px] text-[color:var(--text-muted)]">{msg}</p>}
    </div>
  );
}
