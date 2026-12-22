import { useState } from 'react';
import { FiArchive, FiRotateCcw } from 'react-icons/fi';
import { useAuth } from '../../contexts/useAuth';
import { projectsApi, type Project } from '../../lib/api';

/**
 * Shown above every page of an archived project (AUT-122): it is read-only until restored. People who can change the
 * project's settings can restore it from here.
 */
export default function ArchivedProjectBanner({ project, canRestore }: { project: Project; canRestore: boolean }) {
  const { token } = useAuth();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const by = project.archivedBy && typeof project.archivedBy === 'object' ? project.archivedBy.name : null;
  const when = project.archivedAt ? new Date(project.archivedAt).toLocaleDateString() : null;

  async function restore() {
    if (!token) return;
    setBusy(true);
    const res = await projectsApi.restore(project._id, token);
    if (res.success) {
      // Every page of the project reloads with editing back on.
      window.location.reload();
      return;
    }
    setBusy(false);
    setError(res.message ?? 'Could not restore the project');
  }

  return (
    <div role="status" className="flex flex-wrap items-center gap-3 border-b border-amber-500/30 bg-amber-500/10 px-4 py-2 text-sm sm:px-6 lg:px-8">
      <FiArchive className="shrink-0 text-amber-600 dark:text-amber-400" />
      <p className="min-w-0 flex-1">
        <span className="font-medium">This project is archived and read-only.</span>{' '}
        <span className="text-[color:var(--text-muted)]">
          No new issues, sprints or logged time{when ? ` · archived ${when}` : ''}
          {by ? ` by ${by}` : ''}.
        </span>
        {error && <span className="ml-2 text-red-500">{error}</span>}
      </p>
      {canRestore && (
        <button
          type="button"
          onClick={() => void restore()}
          disabled={busy}
          className="inline-flex items-center gap-1.5 rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-3 py-1.5 text-sm font-medium hover:border-[color:var(--accent)]/50 disabled:opacity-60"
        >
          <FiRotateCcw /> {busy ? 'Restoring…' : 'Restore project'}
        </button>
      )}
    </div>
  );
}
