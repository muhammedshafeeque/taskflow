import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { authApi, portalApi, type PasskeyInfo } from '../../lib/api';
import { createPasskey, passkeyErrorText, passkeysSupported } from '../../lib/passkey';

/**
 * AUT-176: passkeys (Touch ID, Windows Hello, a phone or a security key) for signing in and as the second step.
 * `portal` uses the customer portal's endpoints (AUT-323).
 */
export default function PasskeysCard({ portal = false }: { portal?: boolean }) {
  const { token } = useAuth();
  const calls = portal ? portalApi : authApi;
  const [list, setList] = useState<PasskeyInfo[]>([]);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const supported = passkeysSupported();

  const load = useCallback(async () => {
    if (!token) return;
    const r = await calls.twoFactorStatus(token);
    if (r.success && r.data) setList(r.data.passkeys ?? []);
  }, [token, calls]);
  useEffect(() => {
    void load();
  }, [load]);

  async function add() {
    if (!token) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const opts = await calls.passkeyOptions(token);
      if (!opts.success || !opts.data) throw new Error(opts.message ?? 'Could not start');
      const credential = await createPasskey(opts.data.options);
      const value = password.trim();
      const r = await calls.addPasskey(
        { token: opts.data.token, name: name.trim() || 'Passkey', credential, ...(/^\d{6}$/.test(value) ? { code: value } : { password: value }) },
        token
      );
      if (!r.success) throw new Error(r.message ?? 'Could not add the passkey');
      setNotice('Passkey added. You can now use it to sign in.');
      setAdding(false);
      setName('');
      setPassword('');
      await load();
    } catch (err) {
      setError(passkeyErrorText(err));
    } finally {
      setBusy(false);
    }
  }
  async function rename(p: PasskeyInfo) {
    if (!token) return;
    const next = prompt('New name for this passkey', p.name);
    if (!next?.trim()) return;
    const r = await calls.renamePasskey(p.id, next.trim(), token);
    if (!r.success) return setError(r.message ?? 'Could not rename it');
    await load();
  }
  async function remove(p: PasskeyInfo) {
    if (!token || !confirm(`Remove the passkey "${p.name}"? You won't be able to sign in with it.`)) return;
    const r = await calls.removePasskey(p.id, token);
    if (!r.success) return setError(r.message ?? 'Could not remove it');
    await load();
  }

  return (
    <div id="passkeys" className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-6 space-y-3">
      <h2 className="text-base font-medium">Passkeys</h2>
      <p className="text-sm text-[color:var(--text-muted)]">
        Sign in with your fingerprint, face, PIN or a security key instead of a password. A passkey also works as the second step after your password.
      </p>
      {!supported && <p className="text-sm text-[color:var(--text-muted)]">This browser can't use passkeys.</p>}
      {error && <p className="text-sm text-rose-500">{error}</p>}
      {notice && <p role="status" className="text-sm text-emerald-600">{notice}</p>}
      {list.length > 0 && (
        <ul className="divide-y divide-[color:var(--border-subtle)] rounded-lg border border-[color:var(--border-subtle)]">
          {list.map((p) => (
            <li key={p.id} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
              <div>
                <div className="font-medium">{p.name}</div>
                <div className="text-xs text-[color:var(--text-muted)]">
                  {p.lastUsedAt ? `Last used ${new Date(p.lastUsedAt).toLocaleDateString()}` : 'Not used yet'}
                </div>
              </div>
              <div className="flex gap-2">
                <button onClick={() => rename(p)} className="text-xs text-[color:var(--accent)] hover:underline">Rename</button>
                <button onClick={() => remove(p)} className="text-xs text-rose-500 hover:underline">Remove</button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {supported && !adding && (
        <button onClick={() => setAdding(true)} className="btn-primary btn-primary-sm px-4 py-2 rounded-lg text-sm">
          Add a passkey
        </button>
      )}
      {supported && adding && (
        <div className="flex flex-wrap items-end gap-2">
          <label className="text-xs">
            <span className="block mb-1">Name</span>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Work laptop" className="w-44 rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm" />
          </label>
          <label className="text-xs">
            <span className="block mb-1">Password or authenticator code</span>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
              className="w-56 rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
            />
          </label>
          <button disabled={busy} onClick={add} className="btn-primary btn-primary-sm px-4 py-2 rounded-lg text-sm disabled:opacity-50">
            Continue
          </button>
          <button onClick={() => setAdding(false)} className="px-3 py-2 rounded-lg border border-[color:var(--border-subtle)] text-sm">
            Cancel
          </button>
        </div>
      )}
    </div>
  );
}
