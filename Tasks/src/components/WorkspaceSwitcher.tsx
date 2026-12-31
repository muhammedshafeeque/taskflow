import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../contexts/useAuth';
import { organizationsApi, type TaskflowOrganizationSummary } from '../lib/api';

/**
 * The active workspace in the header, and a list to switch to another one (AUT-341). Switching reloads the app
 * on Home, so nothing from the previous workspace stays on screen or in memory.
 */
export default function WorkspaceSwitcher({ reload = () => window.location.assign('/') }: { reload?: () => void }) {
  const { user, token, switchWorkspace } = useAuth();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const box = useRef<HTMLDivElement>(null);

  const [fresh, setFresh] = useState<TaskflowOrganizationSummary[] | null>(null);
  // Names and logos change for everyone: read the list again each time it opens (AUT-343).
  useEffect(() => {
    if (!open || !token) return;
    let live = true;
    void organizationsApi.list(token).then((r) => { if (live && r.success && r.data?.organizations) setFresh(r.data.organizations); }).catch(() => undefined);
    return () => { live = false; };
  }, [open, token]);
  const workspaces: TaskflowOrganizationSummary[] = useMemo(() => fresh ?? user?.organizations ?? [], [fresh, user?.organizations]);
  const active = workspaces.find((w) => w.id === user?.activeOrganizationId);
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? workspaces.filter((w) => w.name.toLowerCase().includes(q)) : workspaces;
  }, [workspaces, query]);

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', esc); };
  }, [open]);

  if (user?.userType !== 'taskflow' || !workspaces.length) return null;
  // Nothing to switch to and nothing to create: no switcher (AUT-341, AUT-344).
  const canCreate = user.canCreateWorkspace === true;
  if (workspaces.length < 2 && !canCreate) return null;

  const go = async (id: string) => {
    if (id === user.activeOrganizationId) { setOpen(false); return; }
    setBusy(id);
    setError(null);
    const r = await switchWorkspace(id);
    setBusy(null);
    if (!r.ok) { setError(r.error ?? 'Could not switch'); return; }
    reload();
  };

  const create = async () => {
    const name = newName.trim();
    if (!name || !token) return;
    setBusy('new');
    setError(null);
    const r = await organizationsApi.create({ name }, token);
    const org = (r.data as { organization?: { _id?: string } } | undefined)?.organization ?? (r.data as { _id?: string } | undefined);
    const id = org && '_id' in org ? String(org._id) : '';
    if (!r.success || !id) { setBusy(null); setError((r as { message?: string }).message ?? 'Could not create the workspace'); return; }
    await go(id);
  };

  const logo = (w?: TaskflowOrganizationSummary) =>
    w?.logoUrl ? <img src={w.logoUrl} alt="" className="h-5 w-5 rounded object-cover" /> : (
      <span aria-hidden className="flex h-5 w-5 items-center justify-center rounded bg-[color:var(--accent)]/15 text-[10px] font-semibold text-[color:var(--accent)]">{(w?.name ?? '?').slice(0, 1).toUpperCase()}</span>
    );

  return (
    <div ref={box} className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`Workspace: ${active?.name ?? 'none'}. Switch workspace`}
        className="flex max-w-[12rem] items-center gap-2 rounded-md border border-[color:var(--border-subtle)] px-2 py-1 text-xs text-[color:var(--text-primary)] hover:bg-[color:var(--bg-elevated)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]/40"
      >
        {logo(active)}
        <span className="truncate">{active?.name ?? 'Choose a workspace'}</span>
        <span aria-hidden className="text-[color:var(--text-muted)]">▾</span>
      </button>
      {open && (
        <div className="absolute left-0 z-30 mt-1 w-72 max-w-[calc(100vw-2rem)] rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-elevated)] p-1 shadow-[0_8px_24px_rgba(0,0,0,0.24)]">
          {workspaces.length > 5 && (
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Find a workspace"
              aria-label="Find a workspace"
              className="mb-1 w-full rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-2 py-1 text-xs outline-none focus:border-[color:var(--accent)]"
            />
          )}
          <ul role="listbox" aria-label="Workspaces" className="max-h-64 overflow-y-auto">
            {shown.map((w) => (
              <li key={w.id}>
                <button
                  type="button"
                  role="option"
                  aria-selected={w.id === user.activeOrganizationId}
                  disabled={busy !== null}
                  onClick={() => void go(w.id)}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-[color:var(--bg-surface)] focus-visible:bg-[color:var(--bg-surface)] focus-visible:outline-none disabled:opacity-60"
                >
                  {logo(w)}
                  <span className="min-w-0 flex-1 truncate">{w.name}</span>
                  {w.status === 'archived' && <span className="text-[10px] text-[color:var(--text-muted)]">Archived</span>}
                  {w.id === user.activeOrganizationId && <span aria-hidden className="text-[color:var(--accent)]">✓</span>}
                  {busy === w.id && <span className="text-[10px] text-[color:var(--text-muted)]">…</span>}
                </button>
              </li>
            ))}
            {!shown.length && <li className="px-2 py-1.5 text-xs text-[color:var(--text-muted)]">No workspace matches</li>}
          </ul>
          {error && <p role="alert" className="px-2 py-1 text-xs text-[color:var(--text-danger,#dc2626)]">{error}</p>}
          <div className="mt-1 border-t border-[color:var(--border-subtle)] pt-1">
            <Link to="/core/company" onClick={() => setOpen(false)} className="block rounded-md px-2 py-1.5 text-xs hover:bg-[color:var(--bg-surface)]">Workspace settings</Link>
            {!canCreate ? null : creating ? (
              <form onSubmit={(e) => { e.preventDefault(); void create(); }} className="flex gap-1 px-1 py-1">
                <input autoFocus value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="Workspace name" aria-label="New workspace name" className="min-w-0 flex-1 rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-2 py-1 text-xs outline-none" />
                <button type="submit" disabled={!newName.trim() || busy !== null} className="rounded-md bg-[color:var(--accent)] px-2 py-1 text-xs text-white disabled:opacity-60">Create</button>
              </form>
            ) : (
              <button type="button" onClick={() => setCreating(true)} className="block w-full rounded-md px-2 py-1.5 text-left text-xs hover:bg-[color:var(--bg-surface)]">Create workspace</button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
