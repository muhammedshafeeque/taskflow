import { useEffect, useState, type FormEvent } from 'react';
import { billingApi, type PaymentAccountInfo } from '../../lib/api';

const NAMES = { razorpay: 'Razorpay', stripe: 'Stripe' } as const;
const EVENTS = { razorpay: 'payment_link.paid', stripe: 'checkout.session.completed' } as const;
const inputCls = 'w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-2 py-1';

/**
 * AUT-249: the workspace's own Razorpay or Stripe account for invoice payment links. Secrets are typed in and
 * stored encrypted; the page only ever shows whether one is saved.
 */
export function PaymentAccountSettings({ token }: { token: string | null }) {
  const [info, setInfo] = useState<PaymentAccountInfo | null>(null);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ provider: 'razorpay' as 'razorpay' | 'stripe', mode: 'test' as 'test' | 'live', publicKey: '', secret: '', webhookSecret: '' });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  const apply = (d: PaymentAccountInfo) => {
    setInfo(d);
    setForm({ provider: d.account?.provider ?? 'razorpay', mode: d.account?.mode ?? 'test', publicKey: d.account?.publicKey ?? '', secret: '', webhookSecret: '' });
  };

  useEffect(() => {
    if (!token) return;
    billingApi.paymentAccount(token).then((res) => {
      if (res.success && res.data) apply(res.data);
    });
  }, [token]);

  async function run(call: () => Promise<{ success: boolean; data?: unknown; message?: string }>, done: string) {
    setBusy(true);
    setMsg('');
    const res = await call();
    setBusy(false);
    if (res.success) {
      if (res.data && typeof res.data === 'object' && 'canChange' in (res.data as object)) apply(res.data as PaymentAccountInfo);
      setMsg(done);
    } else setMsg(res.message ?? 'Something went wrong');
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!token) return;
    await run(() => billingApi.savePaymentAccount(form, token), 'Saved. New payment links use this account; links already sent keep working.');
  }

  if (!info) return null;
  const a = info.account;
  const same = a?.provider === form.provider;
  const summary = a
    ? `Customers pay online through ${NAMES[a.provider]} (${a.mode === 'live' ? 'live' : 'test mode'})${a.hasWebhookSecret ? '' : ', but no webhook secret is saved, so payments are not marked paid yet'}.`
    : info.usingServerKeys
      ? 'Online payments use the server’s own keys for this workspace. Connect your own account to take over.'
      : 'Online payments are off. Connect Razorpay or Stripe to add a pay link to invoices.';
  return (
    <div className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4 text-sm" aria-label="Online payments">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p>{summary}</p>
        {info.canChange && (
          <button type="button" className="text-xs text-[color:var(--accent)] hover:underline" onClick={() => setOpen((o) => !o)}>
            {open ? 'Close' : a ? 'Change' : 'Connect'}
          </button>
        )}
      </div>
      {a && (
        <p className="mt-2 text-xs text-[color:var(--text-muted)]">
          Webhook address for {NAMES[a.provider]} (event {EVENTS[a.provider]}): <code className="break-all">{a.webhookUrl}</code>
        </p>
      )}
      {open && info.canChange && (
        <form onSubmit={save} className="mt-3 grid gap-3 sm:grid-cols-2">
          <label className="space-y-1">
            <span className="block text-[11px] text-[color:var(--text-muted)]">Provider</span>
            <select className={inputCls} value={form.provider} onChange={(e) => setForm((f) => ({ ...f, provider: e.target.value as 'razorpay' | 'stripe' }))}>
              <option value="razorpay">Razorpay</option>
              <option value="stripe">Stripe</option>
            </select>
          </label>
          <label className="space-y-1">
            <span className="block text-[11px] text-[color:var(--text-muted)]">Mode</span>
            <select className={inputCls} value={form.mode} onChange={(e) => setForm((f) => ({ ...f, mode: e.target.value as 'test' | 'live' }))}>
              <option value="test">Test</option>
              <option value="live">Live</option>
            </select>
          </label>
          {form.provider === 'razorpay' && (
            <label className="space-y-1">
              <span className="block text-[11px] text-[color:var(--text-muted)]">Key id</span>
              <input className={inputCls} value={form.publicKey} onChange={(e) => setForm((f) => ({ ...f, publicKey: e.target.value }))} autoComplete="off" />
            </label>
          )}
          <label className="space-y-1">
            <span className="block text-[11px] text-[color:var(--text-muted)]">{form.provider === 'razorpay' ? 'Key secret' : 'Secret key'}</span>
            <input
              type="password"
              className={inputCls}
              value={form.secret}
              placeholder={same && a?.hasSecret ? 'Saved; leave empty to keep it' : ''}
              onChange={(e) => setForm((f) => ({ ...f, secret: e.target.value }))}
              autoComplete="new-password"
            />
          </label>
          <label className="space-y-1">
            <span className="block text-[11px] text-[color:var(--text-muted)]">Webhook secret</span>
            <input
              type="password"
              className={inputCls}
              value={form.webhookSecret}
              placeholder={same && a?.hasWebhookSecret ? 'Saved; leave empty to keep it' : ''}
              onChange={(e) => setForm((f) => ({ ...f, webhookSecret: e.target.value }))}
              autoComplete="new-password"
            />
          </label>
          <div className="flex flex-wrap items-center gap-2 sm:col-span-2">
            <button type="submit" disabled={busy} className="btn-primary rounded-lg px-3 py-1.5 text-sm disabled:opacity-50">
              Save
            </button>
            {a && (
              <button type="button" disabled={busy} className="rounded-lg border border-[color:var(--border-subtle)] px-3 py-1.5 text-sm" onClick={() => token && run(() => billingApi.testPaymentAccount(token), `${NAMES[a.provider]} accepted the saved keys.`)}>
                Test keys
              </button>
            )}
            {a && (
              <button
                type="button"
                disabled={busy}
                className="rounded-lg px-3 py-1.5 text-sm text-[color:var(--danger,#b91c1c)] hover:underline"
                onClick={() => token && window.confirm('Turn off online payments? New invoices get no pay link; links already sent still work and are still marked paid.') && run(() => billingApi.savePaymentAccount({ active: false }, token), 'Online payments are off.')}
              >
                Turn off
              </button>
            )}
          </div>
        </form>
      )}
      {msg && <p className="mt-2 text-xs text-[color:var(--text-muted)]" role="status">{msg}</p>}
    </div>
  );
}
