import { useEffect, useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { api } from '../../lib/api';

type Connection = { provider: 'google' | 'microsoft'; label: string; available: boolean; connected: boolean; email: string | null };

/** AUT-316: Google and Microsoft sign-ins connected to this account: connect one, or remove it. */
export default function ConnectedSignInsCard() {
  const { token } = useAuth();
  const [rows, setRows] = useState<Connection[]>([]);
  const [busy, setBusy] = useState(false);
  // The provider sends the browser back to the profile with the result.
  const [back] = useState(() => {
    const q = new URLSearchParams(window.location.search);
    return { ok: q.get('connection') === 'connected', msg: q.get('connectionMessage') ?? '' };
  });
  const [error, setError] = useState(back.msg && !back.ok ? back.msg : '');
  const [notice, setNotice] = useState(back.msg && back.ok ? back.msg : '');

  useEffect(() => {
    if (!token) return;
    let live = true;
    void api.get<{ hasPassword: boolean; connections: Connection[] }>('/auth/connections', token).then((r) => {
      if (live && r.success && r.data) setRows(r.data.connections);
    });
    return () => {
      live = false;
    };
  }, [token]);
  useEffect(() => {
    if (!back.msg) return;
    const q = new URLSearchParams(window.location.search);
    q.delete('connection');
    q.delete('connectionMessage');
    window.history.replaceState(null, '', `${window.location.pathname}${q.toString() ? `?${q}` : ''}`);
  }, [back.msg]);

  async function connect(p: Connection['provider']) {
    if (!token) return;
    setBusy(true);
    setError('');
    const r = await api.post<{ url: string }>(`/auth/connections/${p}/start`, {}, token);
    setBusy(false);
    if (r.success && r.data?.url) window.location.assign(r.data.url);
    else setError(r.message ?? 'Could not start');
  }
  async function remove(c: Connection) {
    if (!token || !window.confirm(`Remove ${c.label} sign-in? You won't be able to sign in with it until you connect it again.`)) return;
    setBusy(true);
    setError('');
    setNotice('');
    const r = await api.delete<{ connections: Connection[] }>(`/auth/connections/${c.provider}`, token);
    setBusy(false);
    if (r.success && r.data) {
      setRows(r.data.connections);
      setNotice(`${c.label} sign-in removed.`);
    } else setError(r.message ?? 'Could not remove it');
  }

  const shown = rows.filter((c) => c.available || c.connected);
  if (!shown.length) return null;
  return (
    <div id="connected-sign-ins" className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-6 space-y-3">
      <h2 className="text-base font-medium">Connected sign-ins</h2>
      <p className="text-sm text-[color:var(--text-muted)]">Sign in with Google or Microsoft as well as your password.</p>
      {error && <p className="text-sm text-rose-500">{error}</p>}
      {notice && (
        <p role="status" className="text-sm text-emerald-600">
          {notice}
        </p>
      )}
      <ul className="divide-y divide-[color:var(--border-subtle)] rounded-lg border border-[color:var(--border-subtle)]">
        {shown.map((c) => (
          <li key={c.provider} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
            <span>
              <span className="font-medium">{c.label}</span>{' '}
              <span className="text-[color:var(--text-muted)]">{c.connected ? `connected${c.email ? ` as ${c.email}` : ''}` : 'not connected'}</span>
            </span>
            {c.connected ? (
              <button type="button" disabled={busy} className="text-xs text-rose-500 hover:underline" onClick={() => void remove(c)}>
                Remove
              </button>
            ) : (
              <button type="button" disabled={busy || !c.available} className="text-xs text-[color:var(--accent)] hover:underline" onClick={() => void connect(c.provider)}>
                Connect {c.label}
              </button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
