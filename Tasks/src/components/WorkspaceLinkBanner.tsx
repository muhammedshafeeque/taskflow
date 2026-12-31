import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useAuth } from '../contexts/useAuth';

/**
 * A link that names another workspace (?ws=) offers to switch to it when you belong to it, and otherwise says so
 * without saying what the link points to (AUT-342).
 */
export default function WorkspaceLinkBanner({ reload = () => window.location.reload() }: { reload?: () => void }) {
  const { user, switchWorkspace } = useAuth();
  const [params, setParams] = useSearchParams();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const ws = params.get('ws');
  if (!ws || user?.userType !== 'taskflow' || ws === user.activeOrganizationId) return null;
  const target = (user.organizations ?? []).find((o) => o.id === ws && o.status !== 'archived');
  const dismiss = () => {
    const next = new URLSearchParams(params);
    next.delete('ws');
    setParams(next, { replace: true });
  };

  return (
    <div role="status" className="flex flex-wrap items-center gap-2 border-b border-[color:var(--border-subtle)] bg-[color:var(--bg-elevated)] px-4 py-2 text-xs text-[color:var(--text-primary)]">
      {target ? (
        <>
          <span>This link is for the workspace {target.name}.</span>
          <button
            type="button"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              const r = await switchWorkspace(target.id);
              setBusy(false);
              if (r.ok) reload();
              else setError(r.error ?? 'Could not switch');
            }}
            className="rounded-md bg-[color:var(--accent)] px-2 py-1 text-white disabled:opacity-60"
          >
            Switch to {target.name}
          </button>
        </>
      ) : (
        <span>This link is for a workspace you're not a member of.</span>
      )}
      {error && <span role="alert" className="text-[color:var(--text-danger,#dc2626)]">{error}</span>}
      <button type="button" onClick={dismiss} className="ml-auto text-[color:var(--text-muted)] hover:underline">Dismiss</button>
    </div>
  );
}
