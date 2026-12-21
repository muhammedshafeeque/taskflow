import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useAuth } from '../contexts/useAuth';
import { traceabilityApi, projectsApi, type TraceabilityRow, type Project } from '../lib/api';
import { RequirementCoverageList } from '../components/requirements/RequirementCoverageList';
import { useLoad } from '../lib/useLoad';

export default function Traceability() {
  const { projectId } = useParams<{ projectId: string }>();
  const { token } = useAuth();
  const [project, setProject] = useState<Project | null>(null);
  const [rows, setRows] = useState<TraceabilityRow[]>([]);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!token || !projectId) return;
    projectsApi.get(projectId, token).then((res) => {
      if (res.success && res.data) setProject(res.data);
    });
  }, [token, projectId]);

  const { loading } = useLoad((!token || !projectId) ? null : `${token}|${projectId}`, async (active) => {
    if (!token || !projectId) return;
    setError('');
    await traceabilityApi.get(projectId, token).then((res) => {
      if (!active()) return;
      if (res.success && res.data) setRows(res.data);
      else setError(res.message ?? 'Failed to load');
    });
  });

  if (!projectId) return null;

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-y-auto p-6">
      <div className="mb-4 shrink-0">
        <h1 className="text-lg font-semibold text-[color:var(--text-primary)]">
          Traceability {project ? `· ${project.name}` : ''}
        </h1>
        <p className="text-xs text-[color:var(--text-muted)] mt-0.5">
          Signed-off requirements, the stories that deliver them and their test cases; then every issue with its test cases.
        </p>
      </div>

      {token && <RequirementCoverageList projectId={projectId} token={token} />}

      {loading ? (
        <div className="rounded-2xl bg-[color:var(--bg-surface)] border border-[color:var(--border-subtle)] p-8 text-center text-[color:var(--text-muted)] animate-pulse">
          Loading…
        </div>
      ) : error ? (
        <div className="rounded-2xl bg-red-500/10 border border-red-500/30 p-6 text-red-400">{error}</div>
      ) : (
        <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] shrink-0 overflow-x-auto">
          <table className="w-full text-sm min-w-[500px]">
            <thead>
              <tr className="border-b border-[color:var(--border-subtle)] bg-[color:var(--bg-page)]/50">
                <th className="text-left px-6 py-4 font-medium text-[color:var(--text-muted)] w-48">Issue</th>
                <th className="text-left px-6 py-4 font-medium text-[color:var(--text-muted)]">Linked test cases</th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={2} className="px-6 py-8 text-center text-[color:var(--text-muted)]">
                    No issues yet.
                  </td>
                </tr>
              ) : (
                rows.map((row) => (
                  <tr
                    key={row.issueId}
                    className="border-b border-[color:var(--border-subtle)]/60 last:border-b-0 hover:bg-[color:var(--bg-page)]/30"
                  >
                    <td className="px-6 py-4 align-top">
                      <Link
                        to={`/projects/${projectId}/issues/${encodeURIComponent(row.issueKey)}`}
                        className="text-[color:var(--accent)] hover:underline font-medium"
                      >
                        {row.issueKey}
                      </Link>
                      <p className="text-[color:var(--text-primary)] text-xs mt-0.5 line-clamp-2">{row.issueTitle}</p>
                    </td>
                    <td className="px-6 py-4">
                      {row.linkedTestCases.length === 0 ? (
                        <span className="text-[color:var(--text-muted)] italic">Not linked</span>
                      ) : (
                        <ul className="space-y-1">
                          {row.linkedTestCases.map((tc) => (
                            <li key={tc.testCaseId} className="flex items-center gap-2">
                              <Link
                                to={`/projects/${projectId}/test-cases`}
                                className="text-[color:var(--accent)] hover:underline"
                              >
                                {tc.title}
                              </Link>
                              <span className="text-xs text-[color:var(--text-muted)]">({tc.status})</span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
