import { useEffect, useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { organizationsApi } from '../../lib/api';

/**
 * The workspace's own details, for its admins (AUT-343): its web address (slug) and description. The name and logo
 * are edited in the company profile above, which saves them on the workspace itself.
 */
export default function WorkspaceIdentity() {
  const { user, token, refreshUser } = useAuth();
  const orgId = user?.activeOrganizationId;
  const isPlatformAdmin = user?.role === 'admin';
  const isAdmin = isPlatformAdmin || (user?.organizations ?? []).some((o) => o.id === orgId && o.role === 'org_admin');
  const [seatLimit, setSeatLimit] = useState('');
  const [savedSeats, setSavedSeats] = useState('');
  const [slug, setSlug] = useState('');
  const [description, setDescription] = useState('');
  const [saved, setSaved] = useState<{ slug: string; description: string } | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!token || !orgId || !isAdmin) return;
    void organizationsApi.get(orgId, token).then((r) => {
      const o = (r.data as { organization?: { slug?: string; description?: string; seatLimit?: number | null } } | undefined)?.organization;
      if (!r.success || !o) return;
      setSlug(o.slug ?? '');
      setDescription(o.description ?? '');
      setSaved({ slug: o.slug ?? '', description: o.description ?? '' });
      setSeatLimit(o.seatLimit ? String(o.seatLimit) : '');
      setSavedSeats(o.seatLimit ? String(o.seatLimit) : '');
    });
  }, [token, orgId, isAdmin]);

  if (!isAdmin || !saved) return null;
  const seatsDirty = isPlatformAdmin && seatLimit.trim() !== savedSeats;
  const dirty = slug.trim() !== saved.slug || description.trim() !== saved.description || seatsDirty;

  const save = async () => {
    if (!token || !orgId) return;
    setBusy(true);
    setMessage(null);
    const body: { slug?: string; description?: string; seatLimit?: number | null } = {};
    if (seatsDirty) body.seatLimit = seatLimit.trim() ? Number(seatLimit) : null;
    if (slug.trim() !== saved.slug) body.slug = slug.trim().toLowerCase();
    if (description.trim() !== saved.description) body.description = description.trim();
    const r = await organizationsApi.update(orgId, body, token);
    setBusy(false);
    if (!r.success) { setMessage({ ok: false, text: (r as { message?: string }).message ?? 'Could not save' }); return; }
    setSaved({ slug: body.slug ?? saved.slug, description: body.description ?? saved.description });
    if (seatsDirty) setSavedSeats(seatLimit.trim());
    setMessage({ ok: true, text: body.slug ? 'Saved. Links with the old address keep working.' : 'Saved.' });
    void refreshUser();
  };

  return (
    <section aria-labelledby="ws-id-h" className="rounded-lg border border-[color:var(--border-subtle)] p-4">
      <h2 id="ws-id-h" className="text-sm font-semibold text-[color:var(--text-primary)]">Workspace</h2>
      <div className="mt-2 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        <label className="block text-xs">
          <span className="text-[color:var(--text-muted)]">Web address</span>
          <input value={slug} onChange={(e) => setSlug(e.target.value)} aria-label="Web address" className="mt-1 w-full rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-2 py-1 text-sm" />
        </label>
        <label className="block text-xs">
          <span className="text-[color:var(--text-muted)]">Description</span>
          <input value={description} onChange={(e) => setDescription(e.target.value)} aria-label="Description" className="mt-1 w-full rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-2 py-1 text-sm" />
        </label>
        {isPlatformAdmin && (
          <label className="block text-xs">
            <span className="text-[color:var(--text-muted)]">Seat limit (platform administrators only; empty for none)</span>
            <input type="number" min={1} value={seatLimit} onChange={(e) => setSeatLimit(e.target.value)} aria-label="Seat limit" className="mt-1 w-full rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-2 py-1 text-sm" />
          </label>
        )}
      </div>
      <div className="mt-2 flex items-center gap-2">
        <button type="button" disabled={!dirty || busy} onClick={() => void save()} className="rounded-md bg-[color:var(--accent)] px-3 py-1 text-xs text-white disabled:opacity-60">Save workspace</button>
        {message && <span role={message.ok ? 'status' : 'alert'} className="text-xs text-[color:var(--text-muted)]">{message.text}</span>}
      </div>
    </section>
  );
}
