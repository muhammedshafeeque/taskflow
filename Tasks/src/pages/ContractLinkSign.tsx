import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { absoluteApiUrl, contractLinkSignApi, type ContractLinkView } from '../lib/api';

/**
 * Public page a customer contact opens from their personal signing email (AUT-295). No account needed: they
 * read the agreement, type their name, agree to sign electronically, and sign in turn.
 */

function href(url: string): string {
  return url.startsWith('http') ? url : absoluteApiUrl(url.replace(/^\/api/, ''));
}

function when(value?: string | null): string {
  if (!value) return '';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString();
}

export default function ContractLinkSign() {
  const { token = '' } = useParams<{ token: string }>();
  const [view, setView] = useState<ContractLinkView | null>(null);
  const [error, setError] = useState('');
  const [name, setName] = useState('');
  const [consent, setConsent] = useState(false);
  const [declining, setDeclining] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void contractLinkSignApi.get(token).then((r) => {
      if (r.success && r.data) {
        setView(r.data);
        setName((n) => n || r.data!.signerName);
      } else setError(r.message ?? 'This link is not valid.');
    });
  }, [token]);

  async function respond(action: 'sign' | 'decline') {
    setBusy(true);
    setError('');
    const r = action === 'sign' ? await contractLinkSignApi.sign(token, name.trim()) : await contractLinkSignApi.decline(token, reason.trim());
    setBusy(false);
    if (r.success && r.data) setView(r.data);
    else setError(r.message ?? 'Something went wrong');
  }

  return (
    <div className="min-h-screen bg-[color:var(--bg-page)] px-4 py-10 text-[color:var(--text-primary)]">
      <div className="mx-auto max-w-2xl space-y-6">
        {!view ? (
          <p className="text-center text-sm text-[color:var(--text-muted)]" role={error ? 'alert' : undefined}>
            {error || 'Loading…'}
          </p>
        ) : (
          <>
            <div>
              <p className="text-xs uppercase tracking-wide text-[color:var(--text-muted)]">Agreement to sign{view.company ? ` from ${view.company}` : ''}</p>
              <h1 className="text-2xl font-semibold">{view.title}</h1>
              {view.message && <p className="mt-2 whitespace-pre-wrap text-sm text-[color:var(--text-muted)]">{view.message}</p>}
            </div>
            <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-4">
              {view.document && (
                <p className="text-sm">
                  <a href={href(view.document.url)} target="_blank" rel="noreferrer" className="text-[color:var(--accent)] hover:underline">
                    Open the agreement: {view.document.originalName}
                  </a>
                  <span className="text-[color:var(--text-muted)]"> (version {view.document.version})</span>
                </p>
              )}
              {view.signers.length > 0 && (
                <ol className="space-y-1 text-sm" aria-label="Signers">
                  {view.signers.map((s, i) => (
                    <li key={`${s.name}-${i}`} className="flex flex-wrap justify-between gap-2">
                      <span>
                        {s.name} <span className="text-[color:var(--text-muted)]">· {s.side === 'customer' ? 'your side' : view.company}</span>
                      </span>
                      <span className="text-xs text-[color:var(--text-muted)]">{s.signedAt ? `Signed ${when(s.signedAt)}` : 'Not signed yet'}</span>
                    </li>
                  ))}
                </ol>
              )}
              {view.status === 'signed' && view.signedCopyUrl && (
                <p className="text-sm">
                  <a href={href(view.signedCopyUrl)} target="_blank" rel="noreferrer" className="text-[color:var(--accent)] hover:underline">
                    Download the signed agreement
                  </a>
                </p>
              )}
              {view.status === 'cancelled' && <p className="text-sm text-[color:var(--text-muted)]">This signature request is no longer open.</p>}
              {view.status === 'declined' && <p className="text-sm text-rose-500">This agreement was declined.</p>}
              {view.youSigned && view.status !== 'signed' && (
                <p className="text-sm text-emerald-600">You signed this on {when(view.youSigned)}. We'll let you know once everyone has signed.</p>
              )}
              {!view.yourTurn && !view.youSigned && ['sent', 'partially_signed'].includes(view.status) && (
                <p className="text-sm text-[color:var(--text-muted)]">Someone else signs before you. We'll email you when it's your turn.</p>
              )}
              {view.yourTurn &&
                (declining ? (
                  <div className="space-y-2">
                    <label className="block text-sm" htmlFor="decline-reason">
                      Why are you declining? This goes to {view.company || 'the sender'}.
                    </label>
                    <textarea
                      id="decline-reason"
                      className="w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] p-2 text-sm"
                      rows={3}
                      value={reason}
                      onChange={(e) => setReason(e.target.value)}
                    />
                    <div className="flex gap-2">
                      <button type="button" className="rounded-lg border px-4 py-2 text-sm" onClick={() => setDeclining(false)}>
                        Back
                      </button>
                      <button type="button" disabled={busy || !reason.trim()} className="rounded-lg bg-rose-600 px-4 py-2 text-sm text-white disabled:opacity-50" onClick={() => void respond('decline')}>
                        Decline
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-3">
                    <label className="block text-sm font-medium" htmlFor="typed-name">
                      Type your full name to sign
                    </label>
                    <input
                      id="typed-name"
                      className="w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-lg"
                      style={{ fontFamily: '"Brush Script MT", "Segoe Script", cursive' }}
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                    />
                    <label className="flex items-start gap-2 text-sm">
                      <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} className="mt-1" />
                      I have read this agreement and agree that typing my name above is my electronic signature.
                    </label>
                    <div className="flex flex-wrap gap-2">
                      <button type="button" disabled={busy || !consent || name.trim().length < 2} className="btn-primary rounded-lg px-4 py-2 text-sm disabled:opacity-50" onClick={() => void respond('sign')}>
                        {busy ? 'Signing…' : 'Sign the agreement'}
                      </button>
                      <button type="button" className="rounded-lg px-4 py-2 text-sm text-[color:var(--text-muted)]" onClick={() => setDeclining(true)}>
                        Decline
                      </button>
                    </div>
                  </div>
                ))}
              {error && (
                <p className="text-sm text-red-500" role="alert">
                  {error}
                </p>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
