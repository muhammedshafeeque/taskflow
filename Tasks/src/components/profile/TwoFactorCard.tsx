import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { authApi, portalApi, type TwoFactorStatus } from '../../lib/api';
import { signedOutDevicesText } from '../../lib/signedOutDevices';

/**
 * Authenticator-app 2FA: set up (QR + recovery codes) or turn off. Shows how many recovery codes are left and makes
 * new ones (AUT-176). `portal` uses the customer portal's endpoints and its organisation's requirement.
 */
export default function TwoFactorCard({ portal = false }: { portal?: boolean }) {
  const { token, user, refreshUser } = useAuth();
  const calls = portal ? portalApi : authApi;
  const [status, setStatus] = useState<TwoFactorStatus | null>(null);
  const [proof, setProof] = useState('');
  const [regenOpen, setRegenOpen] = useState(false);
  const [setup, setSetup] = useState<{ secret: string; qrDataUrl: string } | null>(null);
  const [code, setCode] = useState('');
  const [codes, setCodes] = useState<string[] | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const enabled = status ? status.enabled : Boolean(user?.twoFactorEnabled);
  const forced = portal ? Boolean(status?.requiredBy) : Boolean(user?.mustSetupTwoFactor);

  const load = useCallback(async () => {
    if (!token) return;
    const r = await calls.twoFactorStatus(token);
    if (r.success && r.data) setStatus(r.data);
  }, [token, calls]);
  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    // Arriving from the "2FA required" redirect: start setup straight away.
    if (forced && !setup && token && new URLSearchParams(window.location.search).get('setup2fa') === '1') void begin();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [forced, token]);

  async function begin() {
    if (!token) return;
    setBusy(true);
    setError('');
    const r = await calls.twoFactorSetup(token);
    setBusy(false);
    if (r.success && r.data) setSetup(r.data);
    else setError(r.message ?? 'Could not start setup');
  }
  async function confirm() {
    if (!token) return;
    setBusy(true);
    setError('');
    const r = await calls.twoFactorConfirm(code.trim(), token);
    setBusy(false);
    if (!r.success || !r.data) return setError(r.message ?? 'Invalid code');
    setCodes(r.data.recoveryCodes);
    setNotice(signedOutDevicesText((r.data as { signedOutSessions?: number }).signedOutSessions));
    setSetup(null);
    setCode('');
    await Promise.all([portal ? null : refreshUser(), load()]);
  }
  async function regenerate() {
    if (!token || !proof.trim()) return;
    setBusy(true);
    setError('');
    const value = proof.trim();
    const r = await calls.regenerateRecoveryCodes(/^\d{6}$/.test(value) ? { code: value } : { password: value }, token);
    setBusy(false);
    if (!r.success || !r.data) return setError(r.message ?? 'Could not make new codes');
    setCodes(r.data.recoveryCodes);
    setNotice('Your old recovery codes no longer work.');
    setProof('');
    setRegenOpen(false);
    await load();
  }
  async function disable() {
    if (!token) return;
    const c = prompt('Enter a current code from your authenticator app (or a recovery code) to turn off 2FA');
    if (!c) return;
    const r = await calls.twoFactorDisable(c.trim(), token);
    if (!r.success) return setError(r.message ?? 'Failed');
    setNotice(signedOutDevicesText((r.data as { signedOutSessions?: number } | undefined)?.signedOutSessions));
    await Promise.all([portal ? null : refreshUser(), load()]);
  }

  return (
    <div id="two-factor" className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-6 space-y-3">
      <div className="flex items-center justify-between">
        <h2 className="text-base font-medium">Two-factor authentication</h2>
        <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${enabled ? 'bg-emerald-500/15 text-emerald-600' : 'bg-slate-500/15 text-[color:var(--text-muted)]'}`}>{enabled ? 'On' : 'Off'}</span>
      </div>
      {forced && !enabled && (
        <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-700 dark:text-amber-300">
          {portal && status?.requiredBy === 'workspace' ? 'Two-factor authentication is required for this portal.' : 'Your organisation requires two-factor authentication.'} Set it up to continue using the app.
        </p>
      )}
      <p className="text-sm text-[color:var(--text-muted)]">Use an authenticator app (Google Authenticator, Microsoft Authenticator, 1Password, Authy…) to generate sign-in codes.</p>
      {error && <p className="text-sm text-rose-500">{error}</p>}
      {notice && <p role="status" className="text-sm text-emerald-600">{notice}</p>}
      {codes && (
        <div className="rounded-lg border border-[color:var(--border-subtle)] p-3 space-y-2">
          <p className="text-sm font-medium">Save these recovery codes somewhere safe. Each works once if you lose your phone.</p>
          <pre className="grid grid-cols-2 gap-1 font-mono text-sm">{codes.map((c) => <span key={c}>{c}</span>)}</pre>
          <button className="text-xs text-[color:var(--accent)] hover:underline" onClick={() => navigator.clipboard?.writeText(codes.join('\n'))}>
            Copy
          </button>
        </div>
      )}
      {!enabled && !setup && (
        <button disabled={busy} onClick={begin} className="btn-primary btn-primary-sm px-4 py-2 rounded-lg text-sm">
          Set up authenticator
        </button>
      )}
      {setup && (
        <div className="flex flex-wrap items-start gap-5">
          <img src={setup.qrDataUrl} alt="Scan with your authenticator app" className="h-44 w-44 rounded-lg bg-white p-2" />
          <div className="space-y-2 min-w-[14rem] flex-1">
            <p className="text-sm">Scan the QR code, or enter this key manually:</p>
            <code className="block break-all rounded bg-[color:var(--bg-page)] px-2 py-1 text-xs">{setup.secret}</code>
            <input
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
              inputMode="numeric"
              placeholder="6-digit code"
              className="w-40 rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm tracking-widest"
            />
            <div className="flex gap-2">
              <button disabled={busy || code.length !== 6} onClick={confirm} className="btn-primary btn-primary-sm px-4 py-2 rounded-lg text-sm disabled:opacity-50">
                Verify & turn on
              </button>
              <button onClick={() => setSetup(null)} className="px-3 py-2 rounded-lg border border-[color:var(--border-subtle)] text-sm">
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
      {enabled && status && (
        <div className="space-y-2">
          <p className={`text-sm ${status.recoveryCodesLow ? 'text-amber-700 dark:text-amber-300' : 'text-[color:var(--text-muted)]'}`}>
            {status.recoveryCodesLeft === 1 ? '1 recovery code left.' : `${status.recoveryCodesLeft} recovery codes left.`}
            {status.recoveryCodesLow ? ' Make new ones so you are not locked out if you lose your phone.' : ''}
          </p>
          {!regenOpen ? (
            <button onClick={() => setRegenOpen(true)} className="text-xs text-[color:var(--accent)] hover:underline">
              Make new recovery codes
            </button>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <label className="sr-only" htmlFor="recovery-proof">Code or password</label>
              <input
                id="recovery-proof"
                type="password"
                value={proof}
                onChange={(e) => setProof(e.target.value)}
                placeholder="Authenticator code or password"
                autoComplete="current-password"
                className="w-64 rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
              />
              <button disabled={busy || !proof.trim()} onClick={regenerate} className="btn-primary btn-primary-sm px-3 py-2 rounded-lg text-sm disabled:opacity-50">
                Make new codes
              </button>
              <button onClick={() => setRegenOpen(false)} className="px-3 py-2 rounded-lg border border-[color:var(--border-subtle)] text-sm">
                Cancel
              </button>
            </div>
          )}
        </div>
      )}
      {enabled && portal && forced && (
        <p className="text-xs text-[color:var(--text-muted)]">
          {status?.requiredBy === 'workspace' ? 'This portal requires it' : 'Your organisation requires it'}, so it can't be turned off.
        </p>
      )}
      {enabled && !(portal && forced) && (
        <button onClick={disable} className="px-3 py-2 rounded-lg border border-rose-500/40 text-sm text-rose-500">
          Turn off
        </button>
      )}
    </div>
  );
}
