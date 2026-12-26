import { useEffect, useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { portalApi } from '../../lib/api';

/** AUT-176: a customer organisation's admin requires two-factor for everyone in the organisation. */
export default function PortalTwoFactorPolicy() {
  const { token } = useAuth();
  const [requiredBy, setRequiredBy] = useState<'workspace' | 'organisation' | null | undefined>(undefined);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!token) return;
    void portalApi.twoFactorStatus(token).then((r) => r.success && r.data && setRequiredBy(r.data.requiredBy ?? null));
  }, [token]);

  async function set(required: boolean) {
    if (!token) return;
    setBusy(true);
    setError('');
    const r = await portalApi.setOrganisationTwoFactor(required, token);
    setBusy(false);
    if (!r.success || !r.data) return setError(r.message ?? 'Could not save');
    setRequiredBy(r.data.requiredBy);
  }

  if (requiredBy === undefined) return null;
  return (
    <div className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-6 space-y-2">
      <h2 className="text-base font-medium">Two-factor for your organisation</h2>
      {requiredBy === 'workspace' ? (
        <p className="text-sm text-[color:var(--text-muted)]">Two-factor is already required for everyone using this portal.</p>
      ) : (
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={requiredBy === 'organisation'} disabled={busy} onChange={(e) => set(e.target.checked)} />
          Require two-factor authentication for everyone in your organisation
        </label>
      )}
      <p className="text-xs text-[color:var(--text-muted)]">People without it set up are asked to set it up before they can use the portal.</p>
      {error && <p className="text-sm text-rose-500">{error}</p>}
    </div>
  );
}
