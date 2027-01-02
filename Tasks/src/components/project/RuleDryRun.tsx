import { useState } from 'react';
import { projectsApi } from '../../lib/api';

type DryRunResult = {
  allowed: boolean;
  violations: Array<{ ruleId: string; ruleName: string; message: string; mode: 'log' | 'enforce' }>;
  logOnly: Array<{ ruleId: string; ruleName: string; message: string; mode: 'log' | 'enforce' }>;
  requiredFields: string[];
  notifyEvents: string[];
};

const ACTIONS: Array<{ value: string; label: string }> = [
  { value: 'issue.create', label: 'Create an issue' },
  { value: 'issue.update', label: 'Edit an issue' },
  { value: 'issue.status_change', label: 'Change its status' },
  { value: 'issue.enter_work_lane', label: 'Move it into a work lane' },
  { value: 'worklog.create', label: 'Log time' },
  { value: 'comment.create', label: 'Comment' },
  { value: 'estimate.submit', label: 'Submit an estimate' },
];

const FLAGS: Array<{ key: string; label: string }> = [
  { key: 'enteringWorkLane', label: 'It is entering a work lane' },
  { key: 'hasPendingEstimate', label: 'It has an estimate waiting for approval' },
  { key: 'laneApproved', label: 'Its estimate for this lane is approved' },
  { key: 'exceedsApproved', label: 'The time logged goes past the approved estimate' },
];

const field = 'block w-full px-2 py-1.5 rounded-md bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-xs';

/**
 * Try the saved project rules on a made-up change, as you, without changing anything (AUT-443). Shows whether the
 * change would be allowed, which rules would block it or only log it, the fields they would require and who would
 * be told.
 */
export default function RuleDryRun({
  projectId,
  token,
  statuses,
  priorities,
  issueTypes,
}: {
  projectId: string;
  token: string;
  statuses: string[];
  priorities: string[];
  issueTypes: string[];
}) {
  const [action, setAction] = useState('issue.status_change');
  const [issue, setIssue] = useState({ type: issueTypes[0] ?? '', priority: priorities[0] ?? '', status: statuses[1] ?? statuses[0] ?? '', title: 'Test issue' });
  const [oldStatus, setOldStatus] = useState(statuses[0] ?? '');
  const [flags, setFlags] = useState<Record<string, boolean>>({});
  const [result, setResult] = useState<DryRunResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);

  async function run(e: React.FormEvent) {
    e.preventDefault();
    setRunning(true);
    setError(null);
    const payload = Object.fromEntries(Object.entries(flags).filter(([, on]) => on));
    const res = await projectsApi.dryRunRules(
      projectId,
      {
        issue,
        action,
        payload,
        ...(action === 'issue.status_change' || action === 'issue.update' ? { oldIssue: { ...issue, status: oldStatus } } : {}),
      },
      token
    );
    setRunning(false);
    if (!res.success || !res.data) {
      setResult(null);
      return setError(res.message || 'Could not try the rules.');
    }
    setResult(res.data as DryRunResult);
  }

  return (
    <section aria-label="Try the rules" className="rounded-xl border border-[color:var(--border-subtle)] p-4 space-y-3">
      <div>
        <p className="text-sm font-medium text-[color:var(--text-primary)]">Try the rules</p>
        <p className="text-[11px] text-[color:var(--text-muted)]">See what the saved rules would do to a change made by you. Nothing is changed or sent.</p>
      </div>
      <form onSubmit={run} className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-3">
          <label className="text-xs text-[color:var(--text-muted)]">
            Change
            <select value={action} onChange={(e) => setAction(e.target.value)} className={field}>
              {ACTIONS.map((a) => (
                <option key={a.value} value={a.value}>
                  {a.label}
                </option>
              ))}
            </select>
          </label>
          <label className="text-xs text-[color:var(--text-muted)]">
            Type
            <select value={issue.type} onChange={(e) => setIssue((i) => ({ ...i, type: e.target.value }))} className={field}>
              {issueTypes.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </label>
          <label className="text-xs text-[color:var(--text-muted)]">
            Priority
            <select value={issue.priority} onChange={(e) => setIssue((i) => ({ ...i, priority: e.target.value }))} className={field}>
              {priorities.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          </label>
          {(action === 'issue.status_change' || action === 'issue.update') && (
            <label className="text-xs text-[color:var(--text-muted)]">
              Status before
              <select value={oldStatus} onChange={(e) => setOldStatus(e.target.value)} className={field}>
                {statuses.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="text-xs text-[color:var(--text-muted)]">
            {action === 'issue.status_change' || action === 'issue.update' ? 'Status after' : 'Status'}
            <select value={issue.status} onChange={(e) => setIssue((i) => ({ ...i, status: e.target.value }))} className={field}>
              {statuses.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </label>
        </div>
        <fieldset className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-[color:var(--text-muted)]">
          <legend className="sr-only">About the change</legend>
          {FLAGS.map((f) => (
            <label key={f.key} className="inline-flex items-center gap-1.5">
              <input type="checkbox" checked={!!flags[f.key]} onChange={(e) => setFlags((x) => ({ ...x, [f.key]: e.target.checked }))} />
              {f.label}
            </label>
          ))}
        </fieldset>
        <button type="submit" disabled={running} className="px-3 py-1.5 rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] text-xs font-medium disabled:opacity-50">
          {running ? 'Trying…' : 'Try it'}
        </button>
      </form>
      {error && (
        <p role="alert" className="text-xs text-red-500">
          {error}
        </p>
      )}
      {result && (
        <div className="space-y-1 text-xs" aria-live="polite">
          <p className={result.allowed ? 'text-emerald-500 font-medium' : 'text-red-500 font-medium'}>{result.allowed ? 'This change would be allowed.' : 'This change would be blocked.'}</p>
          {result.violations.map((v) => (
            <p key={`b-${v.ruleId}`}>
              <span className="font-medium">{v.ruleName}</span> blocks it: {v.message}
            </p>
          ))}
          {result.logOnly.map((v) => (
            <p key={`l-${v.ruleId}`} className="text-[color:var(--text-muted)]">
              <span className="font-medium">{v.ruleName}</span> would only log: {v.message}
            </p>
          ))}
          {result.requiredFields.length > 0 && <p>Fields it would need: {result.requiredFields.join(', ')}</p>}
          {result.notifyEvents.length > 0 && <p className="text-[color:var(--text-muted)]">It would notify: {result.notifyEvents.join(', ')}</p>}
          {result.allowed && !result.violations.length && !result.logOnly.length && !result.requiredFields.length && !result.notifyEvents.length && (
            <p className="text-[color:var(--text-muted)]">No rule applies to this change.</p>
          )}
        </div>
      )}
    </section>
  );
}
