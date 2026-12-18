import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../contexts/useAuth';
import { automationsApi, type AutomationRun } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { GhostButton, Select, StatusPill } from '../moduleKit';
import { STATUS_TONE, when } from './automationUi';

/** Runs, newest first: what happened, and why it went ahead or not. */
export function AutomationHistory({ automationId, canManage }: { automationId?: string; canManage: boolean }) {
  const { token } = useAuth();
  const [status, setStatus] = useState('');
  const [runs, setRuns] = useState<AutomationRun[]>([]);
  const [more, setMore] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState('');
  const { loading, reload } = useLoad(token ? `runs:${automationId}:${status}` : null, async (active) => {
    const r = await automationsApi.runs({ automationId, status }, token!);
    if (!active()) return;
    setRuns(r.data?.runs ?? []);
    setMore(Boolean(r.data?.more));
  });
  const older = async () => {
    const r = await automationsApi.runs({ automationId, status, before: runs[runs.length - 1]?._id }, token!);
    setRuns([...runs, ...(r.data?.runs ?? [])]);
    setMore(Boolean(r.data?.more));
  };
  const again = async (id: string) => {
    setError('');
    const r = await automationsApi.runAgain(id, token!);
    if (!r.success) return setError(r.message ?? 'Could not run it again');
    reload();
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <Select aria-label="Show" value={status} onChange={(e) => setStatus(e.target.value)} className="max-w-xs">
          <option value="">All runs</option>
          <option value="failed">Failed</option>
          <option value="waiting">Waiting</option>
          <option value="done">Done</option>
          <option value="skipped">Did not go ahead</option>
        </Select>
        <GhostButton onClick={reload}>Refresh</GhostButton>
      </div>
      {error && <p role="alert" className="text-sm text-rose-500">{error}</p>}
      {!loading && !runs.length && <p className="rounded-2xl border border-dashed border-[color:var(--border-subtle)] p-8 text-center text-sm text-[color:var(--text-muted)]">Nothing has run yet.</p>}
      <ul className="space-y-2">
        {runs.map((r) => (
          <li key={r._id} className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)]">
            <button className="flex w-full flex-wrap items-center gap-3 px-4 py-3 text-left text-sm" onClick={() => setOpen(open === r._id ? null : r._id)} aria-expanded={open === r._id}>
              <StatusPill label={r.status === 'skipped' ? 'did not go ahead' : r.status} tone={STATUS_TONE[r.status]} />
              <span className="font-medium">{r.hidden ? 'A record you may not see' : r.title}</span>
              {!automationId && <span className="text-[color:var(--text-muted)]">{r.name}</span>}
              {r.chained && <span className="text-xs text-[color:var(--text-muted)]">set off by another automation</span>}
              <span className="ml-auto text-xs text-[color:var(--text-muted)]">{when(r.createdAt)}</span>
            </button>
            {open === r._id && (
              <div className="space-y-3 border-t border-[color:var(--border-subtle)] px-4 py-3 text-sm">
                {r.reason && <p>{r.reason}</p>}
                {r.checks.length > 0 && (
                  <div>
                    <p className="text-[11px] font-medium uppercase tracking-wide text-[color:var(--text-muted)]">Why</p>
                    <ul className="mt-1 space-y-0.5">
                      {r.checks.map((c, i) => (
                        <li key={i}>
                          {c.ok ? '✓' : '✗'} {c.text} <span className="text-[color:var(--text-muted)]">(it was {c.actual})</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {r.steps.length > 0 && (
                  <ol className="space-y-1">
                    {r.steps.map((s) => (
                      <li key={s.id} className="flex flex-wrap items-center gap-2">
                        <StatusPill label={s.status} tone={STATUS_TONE[s.status]} />
                        <span className="font-medium">{s.label}</span>
                        {s.message && <span className="text-[color:var(--text-muted)]">{s.message}</span>}
                        {s.link && <Link className="text-[color:var(--accent)] hover:underline" to={s.link}>Open</Link>}
                      </li>
                    ))}
                  </ol>
                )}
                <div className="flex flex-wrap items-center gap-3 text-xs text-[color:var(--text-muted)]">
                  {r.link && <Link className="text-[color:var(--accent)] hover:underline" to={r.link}>Open the record</Link>}
                  {r.status === 'waiting' && r.nextAt && <span>Tries again {when(r.nextAt)}</span>}
                  {canManage && r.status === 'failed' && <GhostButton onClick={() => again(r._id)}>Run the failed steps again</GhostButton>}
                </div>
              </div>
            )}
          </li>
        ))}
      </ul>
      {more && <GhostButton onClick={older}>Older runs</GhostButton>}
    </div>
  );
}
