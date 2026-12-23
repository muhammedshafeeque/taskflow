import { useEffect, useState } from 'react';
import { sprintsApi, type SprintCapacity } from '../../lib/api';

/**
 * Sprint capacity planning (AUT-123): each person's available hours (and points, when the workspace sets hours per
 * story point) for the sprint's dates next to what is assigned to them, with a warning when the sprint or a person
 * is over capacity. Reloads when `refreshKey` changes (e.g. after issues move in or out of the sprint).
 */
export function SprintCapacityPanel({
  sprintId,
  token,
  refreshKey,
  compact = false,
}: {
  sprintId: string;
  token: string;
  refreshKey?: unknown;
  compact?: boolean;
}) {
  const [data, setData] = useState<SprintCapacity | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    sprintsApi.capacity(sprintId, token).then((res) => {
      if (!active) return;
      if (res.success && res.data) {
        setData(res.data);
        setError('');
      } else setError(res.message ?? 'Could not load capacity');
    });
    return () => {
      active = false;
    };
  }, [sprintId, token, refreshKey]);

  if (error) return <p className="text-xs text-red-400" role="alert">{error}</p>;
  if (!data) return <p className="text-xs text-[color:var(--text-muted)] animate-pulse">Loading capacity…</p>;

  const usePoints = data.hoursPerStoryPoint != null;
  const t = data.totals;
  const over = t.overHours || t.overPoints || data.warnings.length > 0;
  const people = data.members.filter((m) => m.availableHours > 0 || m.committedIssues > 0);

  return (
    <div className="space-y-3" aria-label="Sprint capacity">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-xs">
        <span className="font-medium text-[color:var(--text-primary)]">Capacity</span>
        <span className={t.overHours ? 'text-amber-500' : 'text-[color:var(--text-muted)]'}>
          {t.committedHours} h committed of {t.availableHours} h available
          {t.loadPct != null ? ` (${t.loadPct}%)` : ''}
        </span>
        <span className={t.overPoints ? 'text-amber-500' : 'text-[color:var(--text-muted)]'}>
          {t.committedPoints} pts
          {usePoints && t.availablePoints != null
            ? ` of ${t.availablePoints} pts`
            : data.recentVelocity != null
              ? ` · recent velocity ${data.recentVelocity} pts`
              : ''}
        </span>
        <span className="text-[color:var(--text-muted)]">
          {data.sprint.startDate} – {data.sprint.endDate}
          {data.sprint.datesAssumed ? ' (assumed: set the sprint dates for an exact plan)' : ''}
        </span>
      </div>

      {data.warnings.length > 0 && (
        <ul className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-600 dark:text-amber-400 space-y-0.5" role="alert">
          {data.warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      )}

      {!compact && (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="text-left text-[color:var(--text-muted)]">
                <th className="py-1 pr-3 font-medium">Person</th>
                <th className="py-1 pr-3 font-medium">Days</th>
                <th className="py-1 pr-3 font-medium">Share</th>
                <th className="py-1 pr-3 font-medium">Available</th>
                <th className="py-1 pr-3 font-medium">Assigned</th>
                <th className="py-1 font-medium">Load</th>
              </tr>
            </thead>
            <tbody>
              {people.map((m) => {
                const overRow = m.overHours || m.overPoints;
                return (
                  <tr key={m.userId} className="border-t border-[color:var(--border-subtle)]">
                    <td className="py-1.5 pr-3 text-[color:var(--text-primary)]">
                      {m.name}
                      {m.notMember ? <span className="ml-1 text-[color:var(--text-muted)]">(not a member)</span> : null}
                    </td>
                    <td className="py-1.5 pr-3 text-[color:var(--text-muted)]">
                      {m.workingDays}
                      {m.leaveDays ? ` · ${m.leaveDays} leave` : ''}
                      {m.pendingLeaveDays ? ` · ${m.pendingLeaveDays} pending` : ''}
                      {m.holidayDays ? ` · ${m.holidayDays} holiday` : ''}
                    </td>
                    <td className="py-1.5 pr-3 text-[color:var(--text-muted)]" title={shareTitle(m.shareSource)}>
                      {m.sharePct}%
                    </td>
                    <td className="py-1.5 pr-3 text-[color:var(--text-muted)]">
                      {m.availableHours} h{usePoints && m.availablePoints != null ? ` · ${m.availablePoints} pts` : ''}
                    </td>
                    <td className={`py-1.5 pr-3 ${overRow ? 'text-amber-500' : 'text-[color:var(--text-muted)]'}`}>
                      {m.committedHours} h · {m.committedPoints} pts · {m.committedIssues} issue{m.committedIssues === 1 ? '' : 's'}
                      {m.unestimatedIssues ? ` (${m.unestimatedIssues} not estimated)` : ''}
                    </td>
                    <td className="py-1.5 w-32">
                      <LoadBar pct={m.loadPct} over={overRow} />
                    </td>
                  </tr>
                );
              })}
              {data.unassigned.issues > 0 && (
                <tr className="border-t border-[color:var(--border-subtle)]">
                  <td className="py-1.5 pr-3 text-[color:var(--text-muted)] italic">Unassigned</td>
                  <td colSpan={3} />
                  <td className="py-1.5 pr-3 text-[color:var(--text-muted)]" colSpan={2}>
                    {data.unassigned.hours} h · {data.unassigned.points} pts · {data.unassigned.issues} issue{data.unassigned.issues === 1 ? '' : 's'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          {!over && people.length > 0 && (
            <p className="mt-2 text-xs text-[color:var(--text-muted)]">Everyone is within capacity.</p>
          )}
        </div>
      )}
    </div>
  );
}

function shareTitle(source: 'project_booking' | 'other_bookings' | 'none'): string {
  if (source === 'project_booking') return 'Share of their time booked on this project';
  if (source === 'other_bookings') return 'Time left after their bookings on other projects';
  return 'No bookings: full time';
}

function LoadBar({ pct, over }: { pct: number | null; over: boolean }) {
  if (pct == null) return <span className="text-[color:var(--text-muted)]">no capacity</span>;
  return (
    <div className="flex items-center gap-2">
      <div className="h-1.5 flex-1 rounded bg-[color:var(--bg-page)] overflow-hidden">
        <div className={`h-full ${over ? 'bg-amber-500' : 'bg-[color:var(--accent)]'}`} style={{ width: `${Math.min(100, pct)}%` }} />
      </div>
      <span className={over ? 'text-amber-500' : 'text-[color:var(--text-muted)]'}>{pct}%</span>
    </div>
  );
}
