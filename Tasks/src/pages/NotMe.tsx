import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api } from '../lib/api';

/** "It wasn't me" from a security email (AUT-178): signs out every session on the account. */
export default function NotMe() {
  const [params] = useSearchParams();
  const token = params.get('token') ?? '';
  const [answer, setState] = useState<{ done: boolean; message: string; count?: number } | null>(null);
  // A link with no code says so at once (no effect needed).
  const state = answer ?? (token ? null : { done: false, message: 'This link is missing its code. Open it from the email again.' });

  async function confirm() {
    const r = await api.post<{ signedOutSessions: number }>('/auth/not-me', { token });
    setState(r.success ? { done: true, message: '', count: r.data?.signedOutSessions } : { done: false, message: r.message ?? 'That did not work.' });
  }

  return (
    <div className="min-h-screen flex items-center justify-center px-4" style={{ background: 'var(--auth-page-bg)' }}>
      <div className="w-full max-w-md rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-modal)] p-8 space-y-4">
        <h1 className="text-xl font-semibold">Secure your account</h1>
        {state?.done ? (
          <>
            <p className="text-sm">Everyone is signed out of your account{typeof state.count === 'number' ? ` (${state.count} ${state.count === 1 ? 'session' : 'sessions'})` : ''}.</p>
            <p className="text-sm text-[color:var(--text-muted)]">Reset your password now so whoever signed in can't sign in again.</p>
            <Link to="/forgot-password" className="btn-primary inline-block rounded-lg px-4 py-2 text-sm">Reset password</Link>
          </>
        ) : (
          <>
            <p className="text-sm text-[color:var(--text-muted)]">If you didn't make the change in the email, sign everyone out of your account now, including on this device.</p>
            {state?.message && <p role="alert" className="text-sm text-rose-500">{state.message}</p>}
            <button disabled={!token} onClick={confirm} className="btn-primary w-full rounded-lg py-2.5 text-sm disabled:opacity-50">
              Sign everyone out
            </button>
          </>
        )}
      </div>
    </div>
  );
}
