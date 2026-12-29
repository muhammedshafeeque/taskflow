import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useAuth } from '../contexts/useAuth';
import { projectsApi, type StageEstimate } from '../lib/api';
import { useLoad } from '../lib/useLoad';
import { useProjectPermissions } from '../hooks/useProjectPermissions';
import { PROJECT_PERMISSIONS } from '@shared/constants/permissions';

export default function EstimateApprovals() {
  const { projectId: routeProjectId } = useParams<{ projectId: string }>();
  const { token } = useAuth();
  const [chosenProjectId, setProjectId] = useState(routeProjectId ?? '');
  // On a project's page, that project (derived: AUT-69).
  const projectId = routeProjectId || chosenProjectId;
  const [items, setItems] = useState<StageEstimate[]>([]);
  const [error, setError] = useState('');

  // Whether the project uses estimate approval (AUT-278): off and nothing waiting reads differently from "nothing pending".
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const { can } = useProjectPermissions(projectId || undefined);
  const canChangeSetting = can(PROJECT_PERMISSIONS.SETTING.PROJECT_SETTING.UPDATE);

  const { loading } = useLoad(token && projectId ? `${token}:${projectId}` : null, async (active) => {
    const [res, project] = await Promise.all([projectsApi.getEstimateApprovals(projectId, token!), projectsApi.get(projectId, token!)]);
    if (!active()) return;
    setError(res.success ? '' : (res.message ?? 'Failed to load'));
    if (res.success && res.data) setItems(Array.isArray(res.data) ? res.data : []);
    setEnabled(project.success && project.data ? project.data.estimateApprovalEnabled === true : null);
  });
  const off = enabled === false;
  const settingLink = canChangeSetting && projectId ? (
    <Link to={`/projects/${projectId}/settings`} className="text-[color:var(--accent)] hover:underline">
      Turn it on in project settings
    </Link>
  ) : null;

  return (
    <div className="p-8 animate-fade-in w-full">
      <h1 className="text-xl font-semibold text-[color:var(--text-primary)]">Estimate approvals</h1>
      <p className="text-sm text-[color:var(--text-muted)] mt-1">
        Pending stage estimates awaiting approval for this project.
      </p>
      {!routeProjectId && (
        <div className="mt-4 flex gap-2">
          <input
            type="text"
            placeholder="Project ID"
            value={projectId}
            onChange={(e) => setProjectId(e.target.value)}
            className="flex-1 px-3 py-1.5 rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] text-sm"
          />
        </div>
      )}
      {error && <p className="text-sm text-red-500 mt-2">{error}</p>}
      {loading ? (
        <p className="text-sm text-[color:var(--text-muted)] mt-4">Loading…</p>
      ) : off && items.length === 0 ? (
        <div className="mt-4 rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4 text-sm text-[color:var(--text-muted)]">
          <p className="font-medium text-[color:var(--text-primary)]">Estimate approval is off for this project.</p>
          <p className="mt-1">
            Estimates are saved without approval.{' '}
            {settingLink ?? 'A project admin can turn it on in project settings.'}
          </p>
        </div>
      ) : (
        <ul className="mt-4 space-y-2">
          {off && (
            <li className="text-sm text-[color:var(--text-muted)]">
              Estimate approval is now off for this project. These were waiting before it was turned off; open one to decide it.
            </li>
          )}
          {items.length === 0 ? (
            <li className="text-sm text-[color:var(--text-muted)]">No estimates are waiting for approval.</li>
          ) : (
            items.map((e) => {
              const issue = e.issue as unknown as { _id?: string; key?: string; title?: string };
              const issueKey = issue.key ?? issue._id;
              const issuePath = projectId && issueKey
                ? `/projects/${projectId}/issues/${encodeURIComponent(String(issueKey))}`
                : '#';
              return (
                <li key={e._id} className="p-3 rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)]">
                  <Link to={issuePath} className="text-sm font-medium text-[color:var(--accent)] hover:underline">
                    {issueKey}
                  </Link>
                  {issue.title && (
                    <span className="text-xs text-[color:var(--text-muted)] ml-2">{issue.title}</span>
                  )}
                  <span className="text-xs text-[color:var(--text-muted)] ml-2">
                    {e.laneId} · {e.minutes}m · pending
                  </span>
                </li>
              );
            })
          )}
        </ul>
      )}
    </div>
  );
}
