import { useState } from 'react';
import { issuesApi, type IssueTime } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { formatMinutes, parseDuration } from './workLogFormat';

/** Original, logged and remaining time on an issue, with the roll-up over its sub-tasks (AUT-127). */

const fmt = (m: number | null | undefined) => (m == null ? '—' : m === 0 ? '0m' : formatMinutes(m));

function Bar({ logged, remaining, original }: { logged: number; remaining: number; original: number }) {
  const total = Math.max(original, logged + remaining, 1);
  return (
    <div className="relative h-2 rounded-full bg-[color:var(--bg-page)] overflow-hidden" aria-hidden>
      <div className="absolute inset-y-0 left-0 bg-[color:var(--accent)]" style={{ width: `${(logged / total) * 100}%` }} />
      <div className="absolute inset-y-0 bg-amber-400/60" style={{ left: `${(logged / total) * 100}%`, width: `${(remaining / total) * 100}%` }} />
      {original > 0 && original < total && <div className="absolute inset-y-0 w-0.5 bg-[color:var(--text-primary)]" style={{ left: `${(original / total) * 100}%` }} />}
    </div>
  );
}

export function IssueTimeTracking({
  issueId,
  token,
  refreshKey,
  canEdit,
  onSetRemaining,
}: {
  issueId: string;
  token: string;
  /** Changes whenever logged time or estimates change, so the numbers reload. */
  refreshKey: string;
  canEdit: boolean;
  onSetRemaining: (minutes: number | null) => Promise<void> | void;
}) {
  const [time, setTime] = useState<IssueTime | null>(null);
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);

  useLoad(`${issueId}|${refreshKey}`, async (active) => {
    const res = await issuesApi.getTime(issueId, token);
    if (active() && res.success && res.data) setTime(res.data);
  });

  async function save() {
    const raw = value.trim();
    if (!raw) {
      await onSetRemaining(null);
      setEditing(false);
      return;
    }
    const minutes = raw === '0' || /^0+[dhms]$/i.test(raw) ? 0 : parseDuration(raw);
    if (minutes == null) {
      setError('e.g. 2h 30m, or 0');
      return;
    }
    setError(null);
    await onSetRemaining(Math.round(minutes));
    setEditing(false);
  }

  if (!time) return null;
  const r = time.rollup;
  return (
    <div className="space-y-2" aria-label="Time tracking">
      <Bar logged={time.loggedMinutes} remaining={time.remainingMinutes ?? 0} original={time.originalMinutes ?? 0} />
      <dl className="grid grid-cols-3 gap-1 type-meta">
        <div>
          <dt>Original</dt>
          <dd className="text-[color:var(--text-primary)] font-medium">{fmt(time.originalMinutes)}</dd>
        </div>
        <div>
          <dt>Logged</dt>
          <dd className="text-[color:var(--text-primary)] font-medium">{fmt(time.loggedMinutes)}</dd>
        </div>
        <div>
          <dt>Remaining</dt>
          <dd>
            {editing ? (
              <input
                aria-label="Remaining time"
                autoFocus
                value={value}
                onChange={(e) => setValue(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void save();
                  if (e.key === 'Escape') setEditing(false);
                }}
                onBlur={() => void save()}
                placeholder="e.g. 3h"
                className="w-full px-1.5 py-0.5 rounded bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-[color:var(--text-primary)]"
              />
            ) : canEdit ? (
              <button
                type="button"
                className="font-medium text-[color:var(--text-primary)] hover:underline"
                title={time.remainingSet ? 'Set by hand. Clear it to follow the original estimate.' : 'Original minus logged. Click to set.'}
                onClick={() => {
                  setValue(time.remainingSet && time.remainingMinutes != null ? fmt(time.remainingMinutes) : '');
                  setError(null);
                  setEditing(true);
                }}
              >
                {fmt(time.remainingMinutes)}
              </button>
            ) : (
              <span className="font-medium text-[color:var(--text-primary)]">{fmt(time.remainingMinutes)}</span>
            )}
          </dd>
        </div>
      </dl>
      {error && <p className="type-meta text-red-400">{error}</p>}
      {time.overEstimate && (
        <p className="type-meta text-amber-500" role="status">
          Logged plus remaining is {fmt(time.overByMinutes)} over the original estimate.
        </p>
      )}
      {r && (
        <div className="pt-1.5 border-t border-[color:var(--border-subtle)]/70 space-y-1">
          <p className="type-meta">With {r.issueCount - 1} issues under it</p>
          <Bar logged={r.loggedMinutes} remaining={r.remainingMinutes} original={r.originalMinutes} />
          <p className="type-meta">
            {fmt(r.originalMinutes)} original · {fmt(r.loggedMinutes)} logged · {fmt(r.remainingMinutes)} remaining
            {r.unestimated > 0 ? ` · ${r.unestimated} without an estimate` : ''}
          </p>
          {r.overEstimate && <p className="type-meta text-amber-500">{fmt(r.overByMinutes)} over the original estimates.</p>}
        </div>
      )}
    </div>
  );
}
