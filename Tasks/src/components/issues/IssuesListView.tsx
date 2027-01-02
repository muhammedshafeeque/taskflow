import { memo } from 'react';
import { Link } from 'react-router-dom';
import { WatchButton } from '../issue';
import { EditIcon } from '../icons/NavigationIcons';
import { FiChevronsDown, FiChevronsUp, FiTrash2 } from 'react-icons/fi';
import type { Issue } from '../../lib/api';
import { Avatar, DueDate, PriorityTag, RelativeDate, StatusPill, TypeTag } from './issueUi';
import TruncatedText from '../TruncatedText';
import { IssueRankDnd, RankHandle } from './IssueRankDnd';
import { rankLineClass, useRankItem, type RankPlace } from './rankDrag';

type MetaGetter = (name: string) => { icon?: string; color?: string } | undefined;

interface IssuesListViewProps {
  issues: Issue[];
  projectId: string | undefined;
  getIssueKey: (issue: Issue) => string;
  getTypeMeta: MetaGetter;
  getPriorityMeta: MetaGetter;
  getStatusMeta: MetaGetter;
  watchingStatus: Record<string, boolean>;
  watchingLoadingId: string | null;
  handleToggleWatch: (issueId: string) => void;
  openEdit: (issue: Issue) => void;
  setConfirmDeleteIssue: (issue: Issue | null) => void;
  navigate: (path: string) => void;
  /** Drag rows to reorder them in the project's priority order (AUT-75); only when listed in that order. */
  onRankMove?: (issueId: string, targetId: string, place: RankPlace) => void;
  /** Move an issue to the top or bottom of the whole order (also across pages). */
  onMoveToEdge?: (issue: Issue, edge: 'top' | 'bottom') => void;
}

export function IssuesListView(props: IssuesListViewProps) {
  const { issues, getIssueKey, onRankMove } = props;
  const list = (
    <ul className="overflow-hidden rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] card-shadow divide-y divide-[color:var(--border-subtle)]/60">
      {issues.map((issue) => (
        <IssueListRow
          key={issue._id}
          issue={issue}
          projectId={props.projectId}
          getIssueKey={props.getIssueKey}
          getTypeMeta={props.getTypeMeta}
          getPriorityMeta={props.getPriorityMeta}
          getStatusMeta={props.getStatusMeta}
          watching={props.watchingStatus[issue._id] ?? false}
          watchLoading={props.watchingLoadingId === issue._id}
          handleToggleWatch={props.handleToggleWatch}
          openEdit={props.openEdit}
          setConfirmDeleteIssue={props.setConfirmDeleteIssue}
          navigate={props.navigate}
          onRankMove={props.onRankMove}
          onMoveToEdge={props.onMoveToEdge}
        />
      ))}
    </ul>
  );
  if (!onRankMove) return list;
  return (
    <IssueRankDnd issues={issues} getIssueKey={getIssueKey} onMove={onRankMove}>
      {list}
    </IssueRankDnd>
  );
}

type RowProps = Omit<IssuesListViewProps, 'issues' | 'watchingStatus' | 'watchingLoadingId'> & { issue: Issue; watching: boolean; watchLoading: boolean };

/** One issue row, memoized so a change to another row (a watch, a rank) doesn't redraw it (AUT-418). */
const IssueListRow = memo(function IssueListRow({
  issue,
  projectId,
  getIssueKey,
  getTypeMeta,
  getPriorityMeta,
  getStatusMeta,
  watching,
  watchLoading,
  handleToggleWatch,
  openEdit,
  setConfirmDeleteIssue,
  navigate,
  onRankMove,
  onMoveToEdge,
}: RowProps) {
  const { setNodeRef, handleProps, isDragging, place } = useRankItem(issue._id, !onRankMove);
  const pid = projectId ?? (typeof issue.project === 'object' && issue.project ? issue.project._id : '');
  const key = getIssueKey(issue);
  const href = pid ? `/projects/${pid}/issues/${encodeURIComponent(key)}` : '#';
  const assigneeName = typeof issue.assignee === 'object' && issue.assignee ? issue.assignee.name : null;
  const projectName = !projectId && typeof issue.project === 'object' && issue.project ? issue.project.name ?? issue.project.key : null;
  const labels = issue.labels ?? [];

  return (
    <li
      ref={setNodeRef}
      role="button"
      tabIndex={0}
      onClick={(e) => {
        if ((e.target as HTMLElement).closest('a, button')) return;
        if (pid) navigate(href);
      }}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          if (pid) navigate(href);
        }
      }}
      className={`group flex cursor-pointer items-center gap-4 px-4 py-3 outline-none transition-colors hover:bg-[color:var(--bg-elevated)]/70 focus-visible:bg-[color:var(--bg-elevated)] ${
        isDragging ? 'opacity-40' : ''
      } ${rankLineClass(place, true)}`}
    >
      {onRankMove && <RankHandle {...handleProps} className="-mx-1 opacity-50 group-hover:opacity-100" />}
      <div className="min-w-0 flex-1">
        {/* Line 1: key + title */}
        <div className="flex min-w-0 items-center gap-2">
          <span className="shrink-0 font-mono text-[11.5px] font-semibold text-[color:var(--text-muted)] transition-colors group-hover:text-[color:var(--accent)]">
            {key}
          </span>
          {issue.parent && <span className="shrink-0 text-[11px] text-[color:var(--text-muted)]" title="Sub-item">↳</span>}
          <Link to={href} className="min-w-0 truncate text-[14px] font-medium text-[color:var(--text-primary)] hover:text-[color:var(--accent)]">
            <TruncatedText className="block" text={issue.title} />
          </Link>
        </div>

        {/* Line 2: the facts you scan for */}
        <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <StatusPill label={issue.status} meta={getStatusMeta(issue.status)} />
          <TypeTag label={issue.type} meta={getTypeMeta(issue.type)} />
          <PriorityTag label={issue.priority} meta={getPriorityMeta(issue.priority)} />
          {issue.dueDate && (
            <span className="inline-flex items-center gap-1 text-[12px] text-[color:var(--text-muted)]">
              Due <DueDate value={issue.dueDate} />
            </span>
          )}
          {projectName && <span className="truncate text-[12px] text-[color:var(--text-muted)]">{projectName}</span>}
          {labels.slice(0, 3).map((l) => (
            <span key={l} className="hidden max-w-[110px] truncate rounded-full bg-[color:var(--bg-elevated)] px-2 py-px text-[11px] text-[color:var(--text-muted)] sm:inline-block">
              {l}
            </span>
          ))}
          {labels.length > 3 && <span className="hidden text-[11px] text-[color:var(--text-muted)] sm:inline">+{labels.length - 3}</span>}
        </div>
      </div>

      <div className="hidden shrink-0 text-right md:block">
        <RelativeDate value={issue.updatedAt ?? issue.createdAt} />
      </div>

      <Avatar name={assigneeName} size={28} />

      <div className={`flex shrink-0 items-center gap-0.5 transition-opacity ${watching ? '' : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100'}`}>
        <WatchButton
          watching={watching}
          loading={watchLoading}
          onWatch={() => handleToggleWatch(issue._id)}
          onUnwatch={() => handleToggleWatch(issue._id)}
          size="sm"
        />
        {onMoveToEdge && (
          <>
            <button
              type="button"
              onClick={() => onMoveToEdge(issue, 'top')}
              title="Move to top"
              aria-label={`Move ${key} to top`}
              className="rounded-md p-1.5 text-[color:var(--text-muted)] transition hover:bg-[color:var(--accent-subtle)] hover:text-[color:var(--accent)]"
            >
              <FiChevronsUp className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => onMoveToEdge(issue, 'bottom')}
              title="Move to bottom"
              aria-label={`Move ${key} to bottom`}
              className="rounded-md p-1.5 text-[color:var(--text-muted)] transition hover:bg-[color:var(--accent-subtle)] hover:text-[color:var(--accent)]"
            >
              <FiChevronsDown className="h-3.5 w-3.5" />
            </button>
          </>
        )}
        <button
          type="button"
          onClick={() => openEdit(issue)}
          title="Edit issue"
          className="rounded-md p-1.5 text-[color:var(--text-muted)] transition hover:bg-[color:var(--accent-subtle)] hover:text-[color:var(--accent)]"
        >
          <EditIcon className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={() => setConfirmDeleteIssue(issue)}
          title="Delete issue"
          className="rounded-md p-1.5 text-[color:var(--text-muted)] transition hover:bg-red-500/10 hover:text-red-500"
        >
          <FiTrash2 className="h-3.5 w-3.5" />
        </button>
      </div>
    </li>
  );
});
