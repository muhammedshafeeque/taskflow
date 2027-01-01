import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api } from '../../lib/api';

type Pending = { provider: 'google' | 'microsoft'; label: string; accountEmail: string; hasPassword: boolean };

/**
 * AUT-316: a Google or Microsoft sign-in matched an existing account by email, but can't be connected by itself.
 * The person proves the account is theirs with its password or a link sent to its email, then signs in again.
 */
export function LinkSignIn() {
  const [params] = useSearchParams();
  const token = params.get('token') ?? '';
  const [pending, setPending] = useState<Pending | null>(null);
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!token) return;
    void api.get<Pending>(`/auth/link/${encodeURIComponent(token)}`).then((r) => (r.success && r.data ? setPending(r.data) : setError(r.message ?? 'This link has expired. Sign in again to start over.')));
  }, [token]);

  async function withPassword() {
    setBusy(true);
    setError('');
    const r = await api.post<{ linked: boolean }>(`/auth/link/${encodeURIComponent(token)}/password`, { password });
    setBusy(false);
    if (r.success) setDone(`${pending?.label} is connected to your account. Sign in with it again to continue.`);
    else setError(r.message ?? 'Could not connect it');
  }
  async function byEmail() {
    setBusy(true);
    setError('');
    const r = await api.post<{ sentTo: string }>(`/auth/link/${encodeURIComponent(token)}/email`, {});
    setBusy(false);
    if (r.success && r.data) setDone(`We sent a link to ${r.data.sentTo}. Open it within 30 minutes to connect ${pending?.label}.`);
    else setError(r.message ?? 'Could not send the link');
  }

  return (
    <div className="min-h-screen flex items-center justify-center px-4">
      <div className="w-full max-w-md space-y-4 rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-6">
        <h1 className="text-lg font-semibold">Connect {pending?.label ?? 'this sign-in'} to your account</h1>
        {error && <p className="text-sm text-rose-500">{error}</p>}
        {done ? (
          <p role="status" className="text-sm text-emerald-600">
            {done}
          </p>
        ) : (
          pending && (
            <>
              <p className="text-sm text-[color:var(--text-muted)]">
                There is already an account for {pending.accountEmail}. Prove it is yours to connect {pending.label}; after that you can sign in with either.
              </p>
              {pending.hasPassword && (
                <div className="space-y-2">
                  <label className="block text-sm">
                    Password of that account
                    <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm" />
                  </label>
                  <button type="button" disabled={busy || !password} onClick={() => void withPassword()} className="rounded-lg bg-[color:var(--accent)] px-3 py-2 text-sm text-white disabled:opacity-50">
                    Connect with my password
                  </button>
                </div>
              )}
              <button type="button" disabled={busy} onClick={() => void byEmail()} className="text-sm text-[color:var(--accent)] hover:underline">
                Send a link to {pending.accountEmail} instead
              </button>
            </>
          )
        )}
        <Link to="/login" className="block text-sm text-[color:var(--accent)] hover:underline">
          Back to sign in
        </Link>
      </div>
    </div>
  );
}

/** The emailed link: connects the sign-in, then they sign in with it. */
export function LinkSignInConfirm() {
  const [params] = useSearchParams();
  const code = params.get('code') ?? '';
  const [state, setState] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    if (!code) return;
    void api.post<{ linked: boolean; provider: string }>('/auth/link-confirm', { code }).then((r) =>
      setState(r.success ? { ok: true, text: `${r.data?.provider === 'microsoft' ? 'Microsoft' : 'Google'} is connected to your account. You can sign in with it now.` } : { ok: false, text: r.message ?? 'This link has expired or was already used.' })
    );
  }, [code]);
  return (
    <div className="min-h-screen flex flex-col items-center justify-center gap-4 px-4">
      <p className={`text-sm ${state?.ok === false ? 'text-rose-500' : 'text-[color:var(--text-primary)]'}`}>{state?.text ?? (code ? 'Connecting…' : 'This link is not complete.')}</p>
      <Link to="/login" className="text-sm text-[color:var(--accent)] hover:underline">
        Go to sign in
      </Link>
    </div>
  );
}
