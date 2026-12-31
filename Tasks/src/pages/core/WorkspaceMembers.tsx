import { useEffect, useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { organizationsApi, type TaskflowOrganizationDetail } from '../../lib/api';

type Member = TaskflowOrganizationDetail['members'][number];

const when = (d?: string) => (d ? new Date(d).toLocaleDateString() : '—');

/** Workspace members (AUT-346): roles, suspend and reactivate, remove, leave and hand over ownership. */
export default function WorkspaceMembers({ leave = () => window.location.assign('/') }: { leave?: () => void }) {
  const { user, token } = useAuth();
  const orgId = user?.activeOrganizationId;
  const [members, setMembers] = useState<Member[] | null>(null);
  const [version, setVersion] = useState(0);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const reload = () => setVersion((v) => v + 1);

  useEffect(() => {
    if (!token || !orgId) return;
    let live = true;
    void organizationsApi.listMembers(orgId, token).then((r) => { if (live) setMembers(r.success ? r.data?.members ?? [] : []); });
    return () => { live = false; };
  }, [token, orgId, version]);

  if (!token || !orgId) return null;
  const me = members?.find((m) => m.user?._id === user?.id);
  const isAdmin = me?.role === 'org_admin';
  const isOwner = Boolean(me?.isOwner);

  const act = async (fn: () => Promise<{ success: boolean; message?: string }>, done: string, after?: () => void) => {
    setBusy(true);
    setMessage(null);
    const r = await fn();
    setBusy(false);
    if (!r.success) { setMessage({ ok: false, text: r.message ?? 'Something went wrong' }); return; }
    setMessage({ ok: true, text: done });
    if (after) after();
    else reload();
  };
  const btn = 'rounded-md border border-[color:var(--border-subtle)] px-2 py-0.5 text-xs disabled:opacity-60';

  return (
    <div className="p-4 sm:p-6 space-y-3 text-[color:var(--text-primary)]">
      <h1 className="text-lg font-semibold">Members</h1>
      {me?.ownershipOffered && (
        <div role="status" className="flex flex-wrap items-center gap-2 rounded-md border border-[color:var(--border-subtle)] p-2 text-xs">
          <span>You've been offered ownership of this workspace.</span>
          <button type="button" disabled={busy} className={btn} onClick={() => void act(() => organizationsApi.answerOwnership(orgId, true, token), 'You own this workspace now.')}>Accept</button>
          <button type="button" disabled={busy} className={btn} onClick={() => void act(() => organizationsApi.answerOwnership(orgId, false, token), 'You declined.')}>Decline</button>
        </div>
      )}
      {members === null ? (
        <p className="text-sm text-[color:var(--text-muted)]">Loading…</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="text-left text-[color:var(--text-muted)]">
              <tr><th className="py-1 pr-2">Name</th><th className="pr-2">Role</th><th className="pr-2">Status</th><th className="pr-2">Joined</th><th className="pr-2">Last active</th><th /></tr>
            </thead>
            <tbody>
              {members.map((m) => {
                const uid = m.user?._id ?? '';
                const self = uid === user?.id;
                return (
                  <tr key={m._id} className="border-t border-[color:var(--border-subtle)]">
                    <td className="py-1.5 pr-2">{m.user?.name}<div className="text-[color:var(--text-muted)]">{m.user?.email}</div></td>
                    <td className="pr-2">
                      {m.isOwner ? 'Owner' : isAdmin && !self && m.status === 'active' ? (
                        <select aria-label={`Role of ${m.user?.name}`} value={m.role} disabled={busy} onChange={(e) => void act(() => organizationsApi.updateMemberRole(orgId, uid, { role: e.target.value as 'org_admin' | 'org_member' }, token), 'Role changed.')} className="rounded border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-1">
                          <option value="org_member">Member</option>
                          <option value="org_admin">Admin</option>
                        </select>
                      ) : m.role === 'org_admin' ? 'Admin' : 'Member'}
                      {m.ownershipOffered && <span className="ml-1 text-[color:var(--text-muted)]">(ownership offered)</span>}
                    </td>
                    <td className="pr-2 capitalize">{m.status}</td>
                    <td className="pr-2">{when(m.joinedAt)}</td>
                    <td className="pr-2">{when(m.lastActiveAt)}</td>
                    <td className="space-x-1 whitespace-nowrap text-right">
                      {isAdmin && !self && !m.isOwner && m.status === 'active' && <button type="button" disabled={busy} className={btn} onClick={() => void act(() => organizationsApi.setSuspended(orgId, uid, true, token), 'Suspended.')}>Suspend</button>}
                      {isAdmin && !self && m.status === 'suspended' && <button type="button" disabled={busy} className={btn} onClick={() => void act(() => organizationsApi.setSuspended(orgId, uid, false, token), 'Reactivated.')}>Reactivate</button>}
                      {isOwner && !self && m.status === 'active' && !m.ownershipOffered && <button type="button" disabled={busy} className={btn} onClick={() => void act(() => organizationsApi.offerOwnership(orgId, uid, token), `Ownership offered to ${m.user?.name}. They need to accept.`)}>Make owner</button>}
                      {isAdmin && !self && !m.isOwner && <button type="button" disabled={busy} className={btn} onClick={() => { if (window.confirm(`Remove ${m.user?.name} from this workspace?`)) void act(() => organizationsApi.removeMember(orgId, uid, token), 'Removed.'); }}>Remove</button>}
                      {self && !m.isOwner && <button type="button" disabled={busy} className={btn} onClick={() => { if (window.confirm('Leave this workspace?')) void act(() => organizationsApi.removeMember(orgId, uid, token), 'You left.', leave); }}>Leave</button>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {isOwner && <p className="text-xs text-[color:var(--text-muted)]">As the owner you can't leave or be removed. Make another member the owner first; they have to accept.</p>}
      {message && <p role={message.ok ? 'status' : 'alert'} className="text-xs text-[color:var(--text-muted)]">{message.text}</p>}
    </div>
  );
}
