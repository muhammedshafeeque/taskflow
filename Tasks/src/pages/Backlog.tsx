import { useEffect, useState } from 'react';
import {
  DndContext,
  type DragEndEvent,
  PointerSensor,
  KeyboardSensor,
  useSensor,
  useSensors,
  useDroppable,
} from '@dnd-kit/core';
import { CSS } from '@dnd-kit/utilities';
import {
  RankHintContext,
  moveInList,
  preferIssueTargets,
  rankDrop,
  rankLineClass,
  rankMove,
  useRankHint,
  useRankItem,
} from '../components/issues/rankDrag';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { useAuth } from '../contexts/useAuth';
import {
  issuesApi,
  sprintsApi,
  projectsApi,
  type Issue,
  type Sprint,
  type Project,
  getIssueKey,
} from '../lib/api';
import { SprintCapacityPanel } from '../components/sprints/SprintCapacityPanel';
import { MetaBadge } from '../components/MetaBadge';
import { useLoad } from '../lib/useLoad';
import TruncatedText from '../components/TruncatedText';

const BACKLOG_ID = '__backlog__';

function BacklogCard({
  issue,
  projectId,
  getIssueKeyFn,
  getTypeMeta,
  getPriorityMeta,
}: {
  issue: Issue;
  projectId: string;
  getIssueKeyFn: (issue: Issue) => string;
  getTypeMeta: (name: string) => { icon?: string; color?: string } | undefined;
  getPriorityMeta: (name: string) => { icon?: string; color?: string } | undefined;
}) {
  const { setNodeRef, handleProps, transform, isDragging, place } = useRankItem(issue._id);
  const style = transform ? { transform: CSS.Translate.toString(transform) } : undefined;
  return (
    <div
      ref={setNodeRef}
      style={style}
      className={`flex gap-2 min-w-0 rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-3 ${isDragging ? 'opacity-50 shadow-lg' : ''} ${rankLineClass(place)}`}
    >
      <button
        type="button"
        className="shrink-0 touch-none cursor-grab active:cursor-grabbing text-[color:var(--text-muted)] hover:text-[color:var(--text-primary)] p-0.5 -m-0.5"
        aria-label="Drag to reorder"
        {...handleProps}
      >
        <svg className="w-4 h-4" fill="currentColor" viewBox="0 0 16 16" aria-hidden>
          <path d="M5 3a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zm6 0a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zM5 9a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zm6 0a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zM5 12a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zm6 0a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z" />
        </svg>
      </button>
      <Link
        to={`/projects/${projectId}/issues/${encodeURIComponent(getIssueKeyFn(issue))}`}
        className="flex-1 min-w-0 block text-left"
      >
        <p className="text-[11px] font-mono text-[color:var(--text-muted)]">{getIssueKeyFn(issue)}</p>
        <TruncatedText className="block text-sm font-medium text-[color:var(--text-primary)]" text={issue.title} />
        <div className="flex flex-wrap items-center gap-1.5 mt-1">
          <MetaBadge label={issue.type} meta={getTypeMeta(issue.type)} />
          <MetaBadge label={issue.priority} meta={getPriorityMeta(issue.priority)} />
          {issue.storyPoints != null && (
            <span className="text-[10px] text-[color:var(--text-muted)]">{issue.storyPoints} SP</span>
          )}
        </div>
      </Link>
    </div>
  );
}

function BacklogColumn({
  id,
  title,
  count,
  children,
  getStatusMeta,
}: {
  id: string;
  title: string;
  count: number;
  children: React.ReactNode;
  getStatusMeta: (name: string) => { icon?: string; color?: string } | undefined;
}) {
  const { setNodeRef, isOver } = useDroppable({ id });
  const statusMeta = getStatusMeta(title);
  return (
    <div
      ref={setNodeRef}
      className={`flex-1 min-w-[320px] max-w-[480px] rounded-xl border transition-colors ${
        isOver
          ? 'border-[color:var(--accent)] ring-1 ring-[color:var(--accent)]/40'
          : 'border-[color:var(--border-subtle)]'
      } bg-[color:var(--bg-surface)]`}
    >
      <div className="p-4 border-b border-[color:var(--border-subtle)] bg-[color:var(--bg-elevated)] rounded-t-xl">
        <div className="flex items-center gap-2">
          {statusMeta && (
            <MetaBadge label={title} meta={statusMeta} />
          )}
          {!statusMeta && (
            <span className="text-sm font-semibold text-[color:var(--text-primary)]">{title}</span>
          )}
          <span className="text-[11px] text-[color:var(--text-muted)]">{count} issues</span>
        </div>
      </div>
      <div className="p-3 min-h-[200px] space-y-2">{children}</div>
    </div>
  );
}

export default function Backlog() {
  const { projectId } = useParams<{ projectId: string }>();
  const navigate = useNavigate();
  const { token } = useAuth();
  const [backlogIssues, setBacklogIssues] = useState<Issue[]>([]);
  const [sprintIssues, setSprintIssues] = useState<Issue[]>([]);
  const [activeSprint, setActiveSprint] = useState<Sprint | null>(null);
  const [project, setProject] = useState<Project | null>(null);
  const [updatingId, setUpdatingId] = useState<string | null>(null);

  const { loading, reload: refresh } = useLoad(token && projectId ? `${token}:${projectId}` : null, async (active) => {
    const [backlogRes, sprintsRes, projectRes] = await Promise.all([
      issuesApi.list({ page: 1, limit: 500, token: token!, project: projectId!, sprint: 'backlog' }),
      sprintsApi.list(1, 10, projectId!, undefined, token!, 'active'),
      projectsApi.get(projectId!, token!),
    ]);
    if (!active()) return;
    if (backlogRes.success && backlogRes.data) setBacklogIssues(backlogRes.data.data);
    if (projectRes.success && projectRes.data) setProject(projectRes.data);
    if (sprintsRes.success && sprintsRes.data && sprintsRes.data.data.length > 0) {
      const sprint = sprintsRes.data.data[0] as Sprint;
      setActiveSprint(sprint);
      const r = await issuesApi.list({ page: 1, limit: 500, token: token!, project: projectId!, sprint: sprint._id, sort: 'rank' });
      if (active() && r.success && r.data) setSprintIssues(r.data.data);
    } else {
      setActiveSprint(null);
      setSprintIssues([]);
    }
  });

  useEffect(() => {
    if (!projectId) {
      navigate('/projects', { replace: true });
      return;
    }
  }, [projectId, navigate]);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
    useSensor(KeyboardSensor)
  );

  const rankHint = useRankHint();
  const [error, setError] = useState<string | null>(null);

  /**
   * Drop on a card: place the issue before or after it (AUT-75), moving it between backlog and sprint if needed.
   * Drop on the backlog or sprint column itself: just move it there.
   */
  async function handleDragEnd(event: DragEndEvent) {
    rankHint.clear();
    setError(null);
    const drop = rankDrop(event);
    if (!drop || !token || !projectId) return;
    const issueId = String(event.active.id);
    const sprintId = activeSprint?._id;
    const inBacklog = backlogIssues.some((i) => i._id === issueId);
    const issue = [...backlogIssues, ...sprintIssues].find((i) => i._id === issueId);
    if (!issue) return;

    let toBacklog: boolean;
    if ('target' in drop) {
      if (backlogIssues.some((i) => i._id === drop.target)) toBacklog = true;
      else if (sprintIssues.some((i) => i._id === drop.target)) toBacklog = false;
      else return;
    } else if (drop.area === BACKLOG_ID) toBacklog = true;
    else if (sprintId && drop.area === sprintId) toBacklog = false;
    else return;
    const listChanged = toBacklog !== inBacklog;
    if (!listChanged && !('target' in drop)) return;

    // Show the move at once; reload if saving fails.
    const patch = { sprint: toBacklog ? undefined : activeSprint ?? undefined } as Partial<Issue>;
    const place = (list: Issue[]) => {
      const withIt = list.some((i) => i._id === issueId) ? list : [...list, { ...issue, ...patch }];
      return 'target' in drop ? moveInList(withIt, issueId, drop.target, drop.place) : withIt;
    };
    setBacklogIssues((prev) => (toBacklog ? place(prev) : prev.filter((i) => i._id !== issueId)));
    setSprintIssues((prev) => (toBacklog ? prev.filter((i) => i._id !== issueId) : place(prev)));

    setUpdatingId(issueId);
    let failed: string | null = null;
    if (listChanged) {
      const res = await issuesApi.update(issueId, { sprint: toBacklog ? null : sprintId! }, token);
      if (!res.success) failed = res.message || 'Could not move the issue';
    }
    if (!failed && 'target' in drop) {
      const res = await issuesApi.rank(issueId, rankMove(drop.target, drop.place), token);
      if (!res.success) failed = res.message || 'Could not reorder the issue';
    }
    setUpdatingId(null);
    if (failed) {
      setError(failed);
      refresh();
    }
  }

  const getTypeMeta = (name: string) => project?.issueTypes?.find((t) => t.name === name);
  const getPriorityMeta = (name: string) => project?.priorities?.find((p) => p.name === name);
  const getStatusMeta = (name: string) => project?.statuses?.find((s) => s.name === name);

  return (
    <div className="p-8 animate-fade-in">
      <div className="flex items-center justify-between mb-6">
        <h1 className="text-xl font-semibold text-[color:var(--text-primary)]">Backlog</h1>
        <Link
          to={`/projects/${projectId}/sprints`}
          className="text-sm text-[color:var(--accent)] hover:underline"
        >
          Manage sprints →
        </Link>
      </div>

      {error && (
        <p className="mb-3 text-sm text-red-400" role="alert">
          {error}
        </p>
      )}
      {loading ? (
        <div className="text-[color:var(--text-muted)] animate-pulse">Loading…</div>
      ) : (
        <DndContext
          sensors={sensors}
          collisionDetection={preferIssueTargets}
          onDragMove={rankHint.onDragMove}
          onDragOver={rankHint.onDragOver}
          onDragEnd={handleDragEnd}
          onDragCancel={rankHint.clear}
        >
          <RankHintContext.Provider value={rankHint.hint}>
          <div className="flex gap-6 overflow-x-auto pb-4">
            <BacklogColumn
              id={BACKLOG_ID}
              title="Backlog"
              count={backlogIssues.length}
              getStatusMeta={getStatusMeta ?? (() => undefined)}
            >
              {backlogIssues.map((issue) => (
                <div key={issue._id} className={updatingId === issue._id ? 'opacity-50' : ''}>
                  <BacklogCard
                    issue={issue}
                    projectId={projectId!}
                    getIssueKeyFn={getIssueKey}
                    getTypeMeta={getTypeMeta ?? (() => undefined)}
                    getPriorityMeta={getPriorityMeta ?? (() => undefined)}
                  />
                </div>
              ))}
            </BacklogColumn>

            <BacklogColumn
              id={activeSprint ? String(activeSprint._id) : '__sprint_empty__'}
              title={activeSprint?.name ?? 'Sprint (none active)'}
              count={sprintIssues.length}
              getStatusMeta={getStatusMeta ?? (() => undefined)}
            >
              {sprintIssues.map((issue) => (
                <div key={issue._id} className={updatingId === issue._id ? 'opacity-50' : ''}>
                  <BacklogCard
                    issue={issue}
                    projectId={projectId!}
                    getIssueKeyFn={getIssueKey}
                    getTypeMeta={getTypeMeta ?? (() => undefined)}
                    getPriorityMeta={getPriorityMeta ?? (() => undefined)}
                  />
                </div>
              ))}
            </BacklogColumn>
          </div>
          </RankHintContext.Provider>
        </DndContext>
      )}
      {!loading && activeSprint && token && (
        <div className="mt-4 rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4">
          {activeSprint.goal && (
            <p className="mb-3 text-xs text-[color:var(--text-primary)]">
              <span className="text-[color:var(--text-muted)]">Goal of {activeSprint.name}: </span>
              {activeSprint.goal}
            </p>
          )}
          <SprintCapacityPanel
            sprintId={String(activeSprint._id)}
            token={token}
            refreshKey={sprintIssues.map((i) => i._id).join(',')}
          />
        </div>
      )}

      <p className="mt-4 text-xs text-[color:var(--text-muted)]">
        Drag issues to set their priority or move them between Backlog and Sprint. The order is the same one the
        issue list and boards use.
      </p>
    </div>
  );
}
