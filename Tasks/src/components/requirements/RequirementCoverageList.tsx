import { useState } from 'react';
import { Link } from 'react-router-dom';
import { requirementsApi, type RequirementCoverage } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { StatusPill } from '../moduleKit';

/** Requirement → stories → acceptance criteria → test cases (AUT-113). Hidden for people who may not read requirements. */
export function RequirementCoverageList({ projectId, token }: { projectId: string; token: string }) {
  const [rows, setRows] = useState<RequirementCoverage[]>([]);
  useLoad(`${token}|${projectId}`, async (active) => {
    const r = await requirementsApi.coverage(projectId, token);
    if (active()) setRows(r.success && r.data ? r.data : []);
  });
  if (!rows.length) return null;
  return (
    <section aria-label="Requirements" className="mb-6 shrink-0 space-y-2">
      <h2 className="text-sm font-semibold">Requirements</h2>
      {rows.map((r) => {
        const full = r.criteria > 0 && r.covered === r.criteria && r.stories.every((s) => s.criteria.length > 0);
        const behind = r.signedVersion !== null && r.plannedVersion !== null && r.signedVersion > r.plannedVersion;
        return (
          <details key={r.id} className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-3 text-sm">
            <summary className="cursor-pointer">
              <span className="font-mono text-xs text-[color:var(--text-muted)]">{r.key}</span> <span className="font-medium">{r.title}</span>{' '}
              {r.stories.length === 0 ? <StatusPill label="No stories yet" /> : <StatusPill label={`${r.covered} of ${r.criteria} criteria have a test case`} tone={full ? 'green' : 'amber'} />}{' '}
              {behind && <StatusPill label={`Version ${r.signedVersion} not planned yet`} tone="amber" />}
            </summary>
            {r.stories.length === 0 ? (
              <p className="mt-2 text-xs text-[color:var(--text-muted)]"><Link to={`/projects/${projectId}/requirements?req=${r.id}`} className="text-[color:var(--accent)] hover:underline">Open the requirement</Link> to plan it once it is signed off.</p>
            ) : (
              <ul className="mt-3 space-y-3">
                {r.stories.map((s) => (
                  <li key={s.id}>
                    <Link to={`/projects/${projectId}/issues/${encodeURIComponent(s.key)}`} className="font-medium text-[color:var(--accent)] hover:underline">{s.key}</Link> {s.title} <span className="text-xs text-[color:var(--text-muted)]">{s.status}</span>
                    <ul className="mt-1 space-y-1 border-l border-[color:var(--border-subtle)] pl-3 text-xs">
                      {s.criteria.length === 0 && <li className="text-amber-600">No acceptance criteria</li>}
                      {s.criteria.map((c, i) => (
                        <li key={i}>
                          {c.text}
                          <span className="block text-[color:var(--text-muted)]">{c.test ? <>Test: <Link to={`/projects/${projectId}/test-cases`} className="text-[color:var(--accent)] hover:underline">{c.test.title}</Link> ({c.test.status})</> : <span className="text-amber-600">No test case</span>}</span>
                        </li>
                      ))}
                    </ul>
                  </li>
                ))}
              </ul>
            )}
          </details>
        );
      })}
    </section>
  );
}
