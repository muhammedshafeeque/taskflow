import { useState } from 'react';
import { api } from '../../lib/api';
import { PrimaryButton, TextArea } from '../../components/moduleKit';
import { useLoad } from '../../lib/useLoad';
import { APP_NAME } from '../../brand';

type SsoPreferences = { microsoftAllowedTenants: string[]; ssoTrustsProviderMfa: boolean };

/**
 * Core → Security: which Microsoft directories may sign in (AUT-169) and whether Google and Microsoft sign-in still
 * ask for the authenticator code (AUT-170).
 */
export default function SsoSettings({ token, canManage }: { token: string | null; canManage: boolean }) {
  const [tenants, setTenants] = useState('');
  const [trust, setTrust] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const { loading } = useLoad(token ? 'core-sso' : null, async (active) => {
    const r = await api.get<SsoPreferences>('/core/preferences', token!);
    if (!active()) return;
    if (r.success && r.data) {
      setTenants((r.data.microsoftAllowedTenants ?? []).join('\n'));
      setTrust(Boolean(r.data.ssoTrustsProviderMfa));
    } else setError(r.message ?? 'Could not load sign-in settings');
  });

  async function save() {
    if (!token) return;
    setBusy(true);
    setError('');
    setSaved(false);
    const r = await api.patch<SsoPreferences>('/core/preferences', { microsoftAllowedTenants: tenants, ssoTrustsProviderMfa: trust }, token);
    setBusy(false);
    if (!r.success || !r.data) return setError(r.message ?? 'Could not save');
    setTenants((r.data.microsoftAllowedTenants ?? []).join('\n'));
    setTrust(Boolean(r.data.ssoTrustsProviderMfa));
    setSaved(true);
  }

  return (
    <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 max-w-3xl space-y-4">
      <div>
        <h2 className="text-sm font-semibold">Google and Microsoft sign-in</h2>
        <p className="mt-1 text-[13px] text-[color:var(--text-muted)]">
          People signing in with Microsoft are matched by their Microsoft account, never by email alone.
        </p>
      </div>
      <label className="block text-sm">
        <span className="font-medium">Microsoft organisations allowed to sign in</span>
        <TextArea
          aria-label="Microsoft organisations allowed to sign in"
          rows={3}
          value={tenants}
          disabled={!canManage || loading}
          onChange={(e) => {
            setTenants(e.target.value);
            setSaved(false);
          }}
          placeholder="00000000-0000-0000-0000-000000000000"
          className="mt-1 w-full font-mono text-xs"
        />
        <span className="mt-1 block text-[12px] text-[color:var(--text-muted)]">
          One directory (tenant) id per line, as shown in Microsoft Entra under Overview. When the server is set up for one Microsoft directory, that directory is
          always allowed. When it is set up for any directory, only the ones listed here can sign in.
        </span>
      </label>
      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          className="mt-1"
          checked={trust}
          disabled={!canManage || loading}
          onChange={(e) => {
            setTrust(e.target.checked);
            setSaved(false);
          }}
        />
        <span>
          <span className="font-medium">Trust Google and Microsoft's own two-factor check</span>
          <span className="block text-[12px] text-[color:var(--text-muted)]">
            When on, people who sign in with Google or Microsoft are not asked for their {APP_NAME} authenticator code. Leave it off unless your Google or Microsoft
            organisation requires two-factor for everyone. Password sign-in always asks for the code.
          </span>
        </span>
      </label>
      {error && <p className="text-sm text-rose-500">{error}</p>}
      {canManage && (
        <div className="flex items-center gap-3">
          <PrimaryButton onClick={save} disabled={busy || loading}>
            Save
          </PrimaryButton>
          {saved && <span className="text-sm text-emerald-600">Saved</span>}
        </div>
      )}
    </div>
  );
}
