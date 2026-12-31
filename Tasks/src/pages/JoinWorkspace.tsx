import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useAuth } from '../contexts/useAuth';
import { workspaceInvitationsApi } from '../lib/api';

type Invite = { workspaceName: string; inviterName: string; email: string; hasAccount: boolean; expiresAt: string };

/** The link in a workspace invitation (AUT-348): make an account, or sign in, and join. */
export default function JoinWorkspace({ reload = () => window.location.assign('/') }: { reload?: () => void }) {
  const { token: link = '' } = useParams();
  const { user, token, switchWorkspace } = useAuth();
  const [invite, setInvite] = useState<Invite | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState(false);

  useEffect(() => {
    let live = true;
    void workspaceInvitationsApi.describe(link).then((r) => {
      if (!live) return;
      if (r.success && r.data) setInvite(r.data);
      else setProblem((r as { message?: string }).message ?? 'This invitation link is not valid');
    });
    return () => { live = false; };
  }, [link]);

  const back = `/join/${encodeURIComponent(link)}`;
  const accept = async () => {
    if (!token) return;
    setBusy(true);
    const r = await workspaceInvitationsApi.accept(link, token);
    if (!r.success || !r.data) { setBusy(false); setProblem((r as { message?: string }).message ?? 'Could not join'); return; }
    await switchWorkspace(r.data.workspaceId);
    reload();
  };
  const decline = async () => {
    if (!token) return;
    setBusy(true);
    const r = await workspaceInvitationsApi.decline(link, token);
    setBusy(false);
    if (!r.success) { setProblem((r as { message?: string }).message ?? 'Could not decline'); return; }
    setProblem('You declined this invitation.');
  };
  const signUp = async () => {
    setBusy(true);
    const r = await workspaceInvitationsApi.signUp(link, { name: name.trim(), password });
    setBusy(false);
    if (!r.success) { setProblem((r as { message?: string }).message ?? 'Could not make your account'); return; }
    setMade(true);
  };

  const box = 'mx-auto mt-16 max-w-md rounded-lg border border-[color:var(--border-subtle)] p-6 text-[color:var(--text-primary)] space-y-3';
  if (problem) return <main className={box}><p role="alert">{problem}</p><Link to="/" className="text-sm text-[color:var(--accent)]">Go to the app</Link></main>;
  if (!invite) return <main className={box}><p>Loading…</p></main>;
  const mine = user?.email?.toLowerCase() === invite.email.toLowerCase();

  return (
    <main className={box}>
      <h1 className="text-lg font-semibold">Join {invite.workspaceName}</h1>
      <p className="text-sm">{invite.inviterName} invited {invite.email}. The link works until {new Date(invite.expiresAt).toLocaleDateString()}.</p>
      {made ? (
        <p className="text-sm">Your account is ready and you're in. <Link to={`/login?returnUrl=${encodeURIComponent('/')}`} className="text-[color:var(--accent)]">Sign in</Link></p>
      ) : user && token ? (
        mine ? (
          <div className="flex gap-2">
            <button type="button" disabled={busy} onClick={() => void accept()} className="rounded-md bg-[color:var(--accent)] px-3 py-1 text-sm text-white disabled:opacity-60">Join</button>
            <button type="button" disabled={busy} onClick={() => void decline()} className="rounded-md border border-[color:var(--border-subtle)] px-3 py-1 text-sm disabled:opacity-60">Decline</button>
          </div>
        ) : (
          <p className="text-sm">You're signed in as {user.email}. Sign out and sign in as {invite.email} to join.</p>
        )
      ) : invite.hasAccount ? (
        <Link to={`/login?returnUrl=${encodeURIComponent(back)}`} className="inline-block rounded-md bg-[color:var(--accent)] px-3 py-1 text-sm text-white">Sign in to join</Link>
      ) : (
        <form onSubmit={(e) => { e.preventDefault(); void signUp(); }} className="space-y-2">
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Your name" aria-label="Your name" className="w-full rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-2 py-1 text-sm" />
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Choose a password" aria-label="Choose a password" autoComplete="new-password" className="w-full rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-2 py-1 text-sm" />
          <button type="submit" disabled={busy || !name.trim() || !password} className="rounded-md bg-[color:var(--accent)] px-3 py-1 text-sm text-white disabled:opacity-60">Make my account and join</button>
        </form>
      )}
    </main>
  );
}
