import { useEffect, useState } from 'react';
import { useAuth } from '../contexts/useAuth';
import { organizationsApi } from '../lib/api';

type Invitation = { id: string; name: string; logoUrl?: string; invitedAt?: string };

/** For people who belong to no workspace yet: their pending invitations and a way to start one (AUT-342). */
export default function NoWorkspace({ reload = () => window.location.assign('/') }: { reload?: () => void }) {
  const { token, user, switchWorkspace, logout } = useAuth();
  const [invitations, setInvitations] = useState<Invitation[] | null>(null);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!token) return;
    void organizationsApi.myInvitations(token).then((r) => setInvitations(r.success ? r.data?.invitations ?? [] : []));
  }, [token]);

  const enter = async (orgId: string) => {
    const r = await switchWorkspace(orgId);
    if (r.ok) reload();
    else setError(r.error ?? 'Could not open the workspace');
  };
  const answer = async (inv: Invitation, accept: boolean) => {
    if (!token) return;
    setBusy(true);
    setError(null);
    const r = await organizationsApi.answerInvitation(inv.id, accept, token);
    setBusy(false);
    if (!r.success) { setError((r as { message?: string }).message ?? 'Something went wrong'); return; }
    if (accept) await enter(inv.id);
    else setInvitations((list) => (list ?? []).filter((i) => i.id !== inv.id));
  };
  const create = async () => {
    if (!token || !name.trim()) return;
    setBusy(true);
    setError(null);
    const r = await organizationsApi.create({ name: name.trim() }, token);
    setBusy(false);
    const org = (r.data as { organization?: { _id?: string } } | undefined)?.organization;
    if (!r.success || !org?._id) { setError((r as { message?: string }).message ?? 'Could not create the workspace'); return; }
    await enter(String(org._id));
  };

  return (
    <main className="mx-auto flex min-h-screen max-w-lg flex-col justify-center gap-6 px-4 py-10 text-[color:var(--text-primary)]">
      <div>
        <h1 className="text-xl font-semibold">You're not in a workspace yet</h1>
        <p className="mt-1 text-sm text-[color:var(--text-muted)]">Join one you've been invited to, or start your own.</p>
      </div>
      <section aria-labelledby="inv-h" className="rounded-lg border border-[color:var(--border-subtle)] p-4">
        <h2 id="inv-h" className="text-sm font-semibold">Invitations</h2>
        {invitations === null ? (
          <p className="mt-2 text-sm text-[color:var(--text-muted)]">Loading…</p>
        ) : invitations.length ? (
          <ul className="mt-2 space-y-2">
            {invitations.map((inv) => (
              <li key={inv.id} className="flex items-center gap-2 text-sm">
                <span className="min-w-0 flex-1 truncate">{inv.name}</span>
                <button type="button" disabled={busy} onClick={() => void answer(inv, true)} className="rounded-md bg-[color:var(--accent)] px-2 py-1 text-xs text-white disabled:opacity-60">Join</button>
                <button type="button" disabled={busy} onClick={() => void answer(inv, false)} className="rounded-md border border-[color:var(--border-subtle)] px-2 py-1 text-xs disabled:opacity-60">Decline</button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-2 text-sm text-[color:var(--text-muted)]">No invitations right now. Ask a workspace admin to invite you.</p>
        )}
      </section>
      {user?.canCreateWorkspace && <section aria-labelledby="new-h" className="rounded-lg border border-[color:var(--border-subtle)] p-4">
        <h2 id="new-h" className="text-sm font-semibold">Create a workspace</h2>
        <form onSubmit={(e) => { e.preventDefault(); void create(); }} className="mt-2 flex gap-2">
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Workspace name" aria-label="Workspace name" className="min-w-0 flex-1 rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-2 py-1 text-sm outline-none focus:border-[color:var(--accent)]" />
          <button type="submit" disabled={busy || !name.trim()} className="rounded-md bg-[color:var(--accent)] px-3 py-1 text-sm text-white disabled:opacity-60">Create</button>
        </form>
      </section>}
      {error && <p role="alert" className="text-sm text-[color:var(--text-danger,#dc2626)]">{error}</p>}
      <button type="button" onClick={() => void logout()} className="self-start text-xs text-[color:var(--text-muted)] hover:underline">Sign out</button>
    </main>
  );
}
