import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useParams, useNavigate, Link, useSearchParams } from 'react-router-dom';
import {
  DndContext,
  DragOverlay,
  type DragEndEvent,
  PointerSensor,
  KeyboardSensor,
  useSensor,
  useSensors,
  useDroppable,
} from '@dnd-kit/core';
import { CSS } from '@dnd-kit/utilities';
import { useAuth } from '../contexts/useAuth';
import { useNotifications } from '../contexts/useNotifications';
import {
  boardsApi,
  issuesApi,
  projectsApi,
  sprintsApi,
  BOARD_SWIMLANE_LABEL,
  type Board,
  type BoardSwimlane,
  type BoardView,
  type Issue,
  type Project,
  type Sprint,
  getIssueKey,
} from '../lib/api';
import { buildLanes, laneCellId, laneKeyOf, lanePatch, parseLaneCellId, wipState } from '../components/boards/swimlanes';
import ConfirmModal from '../components/ConfirmModal';
import { MetaBadge } from '../components/MetaBadge';
import { WatchButton } from '../components/issue';
import { KanbanScrollArea, KanbanDragPreview, IssueSearchInput } from '../components/issues';
import TruncatedText from '../components/TruncatedText';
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
import { DEFAULT_STATUS_NAMES } from '@shared/projectStatuses';
import PinButton from '../components/bookmarks/PinButton';

function StatusMultiSelect({
  selected,
  options,
  label,
  onChange,
}: {
  selected: string[];
  options: string[];
  label?: string;
  onChange: (values: string[]) => void;
}) {
  const [open, setOpen] = useState(false);

  function toggleValue(value: string) {
    onChange(
      selected.includes(value)
        ? selected.filter((v) => v !== value)
        : [...selected, value]
    );
  }

  const selectedCount = selected.length;

  return (
    <div className="relative">
      {label && (
        <label className="block text-xs font-medium text-[color:var(--text-primary)] mb-1">
          {label}
        </label>
      )}
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center justify-between px-3 py-1.5 rounded-md bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-left text-xs text-[color:var(--text-primary)]"
      >
        <span>
          {selectedCount ? `${selectedCount} selected` : 'Select statuses'}
        </span>
        <span className="text-[color:var(--text-muted)]">{open ? '▲' : '▼'}</span>
      </button>
      {open && (
        <div className="absolute z-20 mt-1 w-full py-1 rounded-md bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] shadow-xl max-h-48 overflow-y-auto">
          {options.map((opt) => {
            const isSelected = selected.includes(opt);
            return (
              <button
                key={opt}
                type="button"
                onClick={() => toggleValue(opt)}
                className={`w-full flex items-center gap-2 px-3 py-1.5 text-left text-xs ${
                  isSelected
                    ? 'bg-[color:var(--bg-surface)] text-[color:var(--text-primary)]'
                    : 'text-[color:var(--text-muted)] hover:bg-[color:var(--bg-surface)]'
                }`}
              >
                <span
                  className={`w-4 h-4 rounded border flex items-center justify-center shrink-0 text-[10px] ${
                    isSelected
                      ? 'border-[color:var(--accent)]'
                      : 'border-[color:var(--border-subtle)]'
                  }`}
                >
                  {isSelected ? '✓' : ''}
                </span>
                {opt}
              </button>
            );
          })}
          {options.length === 0 && (
            <div className="px-3 py-2 text-[color:var(--text-muted)] text-xs">
              No statuses configured for this project
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** A column's name and card count, with its WIP limits: red when over the maximum, amber under the minimum (AUT-124). */
function ColumnHeader({
  name,
  count,
  wipMin,
  wipMax,
  getStatusMeta,
}: {
  name: string;
  count: number;
  wipMin?: number | null;
  wipMax?: number | null;
  getStatusMeta: (name: string) => { icon?: string; color?: string } | undefined;
}) {
  const state = wipState(count, wipMin, wipMax);
  const limits = wipMax != null ? `${count}/${wipMax}` : `${count}`;
  const title =
    state === 'over'
      ? `Over the limit of ${wipMax}`
      : state === 'under'
        ? `Under the minimum of ${wipMin}`
        : wipMin != null || wipMax != null
          ? `Limits: ${wipMin ?? 0} to ${wipMax ?? 'no maximum'}`
          : undefined;
  return (
    <div
      className={`p-3 border-b ${
        state === 'over'
          ? 'border-red-500/60 bg-red-500/10'
          : state === 'under'
            ? 'border-amber-500/50 bg-amber-500/10'
            : 'border-[color:var(--border-subtle)] bg-[color:var(--bg-elevated)]'
      }`}
      title={title}
    >
      <div className="flex items-center gap-2">
        <MetaBadge label={name} meta={getStatusMeta(name)} />
        <span
          className={`text-[11px] ${state === 'over' ? 'text-red-500 font-semibold' : state === 'under' ? 'text-amber-600 dark:text-amber-400' : 'text-[color:var(--text-muted)]'}`}
          data-testid={`wip-${name}`}
        >
          {limits} {wipMax != null ? 'cards' : 'issues'}
          {wipMin != null ? ` · min ${wipMin}` : ''}
        </span>
      </div>
    </div>
  );
}

/** One column inside a swimlane: a drop area that sets both the status and the row's field. */
function LaneCell({ id, children }: { id: string; children: React.ReactNode }) {
  const { setNodeRef, isOver } = useDroppable({ id });
  return (
    <div
      ref={setNodeRef}
      className={`w-72 shrink-0 rounded-lg border p-2 min-h-[72px] space-y-2 transition-colors ${
        isOver ? 'border-[color:var(--accent)] ring-1 ring-[color:var(--accent)]/40' : 'border-[color:var(--border-subtle)]'
      } bg-[color:var(--bg-surface)]`}
    >
      {children}
    </div>
  );
}

function BoardColumn({
  statusId,
  name,
  count,
  wipMin,
  wipMax,
  getStatusMeta,
  children,
}: {
  statusId: string;
  name: string;
  count: number;
  wipMin?: number | null;
  wipMax?: number | null;
  getStatusMeta: (name: string) => { icon?: string; color?: string } | undefined;
  children: React.ReactNode;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: statusId });
  return (
    <div
      ref={setNodeRef}
      className={`w-72 shrink-0 rounded-xl overflow-hidden border transition-colors animate-slide-in-right ${
        isOver
          ? 'border-[color:var(--accent)] ring-1 ring-[color:var(--accent)]/40'
          : 'border-[color:var(--border-subtle)]'
      } bg-[color:var(--bg-surface)]`}
    >
      <ColumnHeader name={name} count={count} wipMin={wipMin} wipMax={wipMax} getStatusMeta={getStatusMeta} />
      <div className="p-2 min-h-[200px] space-y-2">{children}</div>
    </div>
  );
}

function BoardCard({
  issue,
  projectId,
  getIssueKeyFn,
  getTypeMeta,
  getPriorityMeta,
  isUpdating,
  watching,
  watchingLoading,
  onToggleWatch,
}: {
  issue: Issue;
  projectId: string;
  getIssueKeyFn: (issue: Issue) => string;
  getTypeMeta: (name: string) => { icon?: string; color?: string } | undefined;
  getPriorityMeta: (name: string) => { icon?: string; color?: string } | undefined;
  isUpdating: boolean;
  watching?: boolean;
  watchingLoading?: boolean;
  onToggleWatch?: () => void;
}) {
  // Drag to another column to change status, or onto another card to prioritise it (AUT-75).
  const { setNodeRef, handleProps, transform, isDragging, place } = useRankItem(issue._id);
  const style = transform ? { transform: CSS.Translate.toString(transform) } : undefined;
  return (
    <div
      ref={setNodeRef}
      style={style}
      className={`flex gap-2 min-w-0 rounded-lg ${isDragging ? 'opacity-50' : ''} ${isUpdating ? 'animate-pulse' : ''} ${rankLineClass(place)}`}
    >
      <button
        type="button"
        className="shrink-0 touch-none cursor-grab active:cursor-grabbing text-[color:var(--text-muted)] hover:text-[color:var(--text-primary)] p-0.5 -m-0.5"
        aria-label="Drag to move or reorder"
        {...handleProps}
      >
        <svg className="w-4 h-4" fill="currentColor" viewBox="0 0 16 16" aria-hidden>
          <path d="M5 3a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zm6 0a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zM5 9a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zm6 0a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zM5 12a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zm6 0a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z" />
        </svg>
      </button>
      <div className="flex-1 min-w-0 rounded-lg bg-[color:var(--bg-surface)] border border-[color:var(--border-subtle)] hover:bg-[color:var(--bg-elevated)] transition">
        <div className="flex items-start gap-2 p-3">
          <Link
            to={`/projects/${projectId}/issues/${encodeURIComponent(getIssueKeyFn(issue))}`}
            className="min-w-0 flex-1 block text-left"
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
          {onToggleWatch && (
            <WatchButton
              watching={watching ?? false}
              loading={watchingLoading ?? false}
              onWatch={onToggleWatch}
              onUnwatch={onToggleWatch}
              size="sm"
            />
          )}
        </div>
      </div>
    </div>
  );
}

/** Every issue matching `filters` (the API returns at most 100 per page). */
async function fetchAllIssues(token: string, filters: Record<string, string>, max = 2000): Promise<Issue[] | null> {
  const out: Issue[] = [];
  for (let page = 1; out.length < max; page += 1) {
    const res = await issuesApi.list({ page, limit: 100, token, ...filters });
    if (!res.success || !res.data) return page === 1 ? null : out;
    out.push(...res.data.data);
    if (page >= (res.data.totalPages ?? 1) || res.data.data.length === 0) break;
  }
  return out;
}

const sprintDates = (sp: Sprint) =>
  sp.startDate || sp.endDate
    ? `${sp.startDate ? new Date(sp.startDate).toLocaleDateString() : '…'} – ${sp.endDate ? new Date(sp.endDate).toLocaleDateString() : '…'}`
    : '';

export default function Boards() {
  const { projectId } = useParams<{ projectId: string }>();
  const navigate = useNavigate();
  const { token } = useAuth();
  const { subscribeProject } = useNotifications();
  const [searchParams, setSearchParams] = useSearchParams();
  const boardParam = searchParams.get('board');
  // Search on the board (AUT-74): kept in the URL so Back and reloads keep it.
  const boardSearch = searchParams.get('q')?.trim() ?? '';
  const boardIssuesRequest = useRef(0);
  function setBoardSearch(text: string) {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (text) next.set('q', text);
        else next.delete('q');
        return next;
      },
      { replace: true }
    );
  }
  const [boards, setBoards] = useState<Board[]>([]);
  const [loading, setLoading] = useState(true);
  const [modal, setModal] = useState(false);
  const [form, setForm] = useState<{ name: string; type: 'Kanban' | 'Scrum'; project: string }>({
    name: '',
    type: 'Kanban',
    project: projectId ?? '',
  });
  const [submitError, setSubmitError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [selectedBoard, setSelectedBoard] = useState<Board | null>(null);
  const [boardIssues, setBoardIssues] = useState<Issue[]>([]);
  const [boardUpdatingId, setBoardUpdatingId] = useState<string | null>(null);
  const [boardError, setBoardError] = useState<string | null>(null);
  const [boardDragId, setBoardDragId] = useState<string | null>(null);
  const [project, setProject] = useState<Project | null>(null);
  const [watchingStatus, setWatchingStatus] = useState<Record<string, boolean>>({});
  const [watchingLoadingId, setWatchingLoadingId] = useState<string | null>(null);
  const [configModal, setConfigModal] = useState(false);
  const [configColumns, setConfigColumns] = useState<Board['columns']>([]);
  const [configError, setConfigError] = useState('');
  const [configSaving, setConfigSaving] = useState(false);
  // Scrum boards show one sprint at a time: the running one unless another is picked.
  const [boardSprints, setBoardSprints] = useState<Sprint[]>([]);
  const [sprintId, setSprintId] = useState<string | null>(null);
  const [sprintsLoaded, setSprintsLoaded] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [notice, setNotice] = useState('');
  // Swimlanes (AUT-124): this person's view of the board, and a note when a move went over a column limit.
  const [view, setView] = useState<BoardView | null>(null);
  const [boardNotice, setBoardNotice] = useState('');
  const [configSwimlane, setConfigSwimlane] = useState<BoardSwimlane>('none');
  const swimlane: BoardSwimlane = view?.swimlane ?? selectedBoard?.swimlane ?? 'none';
  const collapsed = new Set(view?.collapsedLanes ?? []);
  const isScrum = selectedBoard?.type === 'Scrum';
  const currentSprint = boardSprints.find((sp) => sp._id === sprintId) ?? null;

  function selectBoard(board: Board | null) {
    setSelectedBoard(board);
    setBoardIssues([]);
    setBoardSprints([]);
    setSprintId(null);
    setSprintsLoaded(false);
    setBoardError(null);
    setBoardNotice('');
    setView(null);
    setSearchParams(board ? { board: board._id } : {}, { replace: true });
  }

  // Load this person's view (swimlanes, collapsed rows) of the open board.
  useEffect(() => {
    if (!token || !selectedBoard?._id) return;
    let active = true;
    boardsApi.getView(selectedBoard._id, token).then((res) => {
      if (active && res.success && res.data) setView(res.data);
    });
    return () => {
      active = false;
    };
  }, [token, selectedBoard?._id]);

  async function saveView(patch: { swimlane?: BoardSwimlane | null; collapsedLanes?: string[] }) {
    if (!token || !selectedBoard) return;
    // Show the change at once; the saved view replaces it.
    setView((prev) =>
      prev
        ? {
            ...prev,
            ...(patch.swimlane !== undefined ? { mine: patch.swimlane, swimlane: patch.swimlane ?? prev.boardSwimlane } : {}),
            ...(patch.collapsedLanes ? { collapsedLanes: patch.collapsedLanes } : {}),
          }
        : prev
    );
    const res = await boardsApi.saveView(selectedBoard._id, patch, token);
    if (res.success && res.data) setView(res.data);
    else setBoardError(res.message ?? 'Could not save your board view');
  }

  function toggleLane(key: string) {
    const next = collapsed.has(key) ? [...collapsed].filter((k) => k !== key) : [...collapsed, key];
    saveView({ collapsedLanes: next });
  }

  function loadBoardList() {
    if (!token || !projectId) return Promise.resolve();
    return boardsApi.list(1, 100, projectId, token).then((res) => {
      if (res.success && res.data) setBoards(res.data.data);
    });
  }

  function loadBoardIssues() {
    if (!token || !selectedBoard || !projectId) return;
    if (isScrum && !sprintsLoaded) return;
    if (isScrum && !sprintId) {
      setBoardIssues([]);
      return;
    }
    // In the project's priority order (AUT-75), so dragging cards up and down sets it.
    const filters: Record<string, string> = { project: projectId, sort: 'rank' };
    if (isScrum && sprintId) filters.sprint = sprintId;
    if (boardSearch) filters.q = boardSearch;
    // Typing a search fires several loads: only the newest one's result is shown.
    const request = ++boardIssuesRequest.current;
    fetchAllIssues(token, filters).then((issues) => {
      if (request !== boardIssuesRequest.current) return;
      if (issues) setBoardIssues(issues);
      else setBoardError('Could not load issues for this board');
    });
  }

  function loadBoardSprints(keepSelection = true) {
    if (!token || !selectedBoard || selectedBoard.type !== 'Scrum' || !projectId) return;
    sprintsApi.list(1, 100, projectId, selectedBoard._id, token).then((res) => {
      const list = res.success && res.data ? res.data.data.filter((sp) => sp.status !== 'completed') : [];
      setBoardSprints(list);
      setSprintId((prev) =>
        keepSelection && prev && list.some((sp) => sp._id === prev)
          ? prev
          : (list.find((sp) => sp.status === 'active') ?? list.find((sp) => sp.status === 'planned'))?._id ?? null
      );
      setSprintsLoaded(true);
    });
  }

  async function confirmDeleteBoard() {
    if (!token || !selectedBoard) return;
    setDeleteOpen(false);
    const res = await boardsApi.delete(selectedBoard._id, token);
    if (!res.success) {
      setBoardError(res.message ?? 'Could not delete the board');
      return;
    }
    setNotice(res.data?.message ?? 'Board deleted');
    selectBoard(null);
    loadBoardList();
  }

  useEffect(() => {
    if (!projectId) {
      navigate('/projects', { replace: true });
      return;
    }
  }, [projectId, navigate]);

  useEffect(() => {
    if (!projectId) return;
    return subscribeProject(projectId, () => {
      loadBoardList();
      // Sprint changes (started, completed, moved) arrive the same way; reloading sprints reloads the issues.
      if (selectedBoard?.type === 'Scrum') loadBoardSprints();
      else loadBoardIssues();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, subscribeProject, token, selectedBoard, sprintId, sprintsLoaded]);

  useEffect(() => {
    if (!token || !projectId) return;
    setLoading(true);
    loadBoardList().then(() => setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, projectId]);

  // Open the board named in ?board= (links from the sprint list), or close it when the param goes away.
  useEffect(() => {
    if (!boardParam) {
      if (selectedBoard) selectBoard(null);
      return;
    }
    if (selectedBoard?._id === boardParam) return;
    const b = boards.find((x) => x._id === boardParam);
    if (b) {
      setSelectedBoard(b);
      setBoardIssues([]);
      setBoardSprints([]);
      setSprintId(null);
      setSprintsLoaded(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boardParam, boards]);

  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => loadBoardSprints(false), [token, selectedBoard?._id]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(loadBoardIssues, [token, selectedBoard?._id, sprintId, sprintsLoaded, boardSearch]);

  useEffect(() => {
    if (!token || boardIssues.length === 0) return;
    const ids = boardIssues.map((i) => i._id);
    issuesApi.getWatchingStatusBatch(ids, token).then((res) => {
      if (res.success && res.data) setWatchingStatus(res.data);
    });
  }, [token, boardIssues.map((i) => i._id).join(',')]);

  useEffect(() => {
    if (!token || !selectedBoard) return;
    const pid = typeof selectedBoard.project === 'object' ? selectedBoard.project._id : projectId;
    if (!pid) return;
    projectsApi.get(pid, token).then((res) => {
      if (res.success && res.data) setProject(res.data);
    });
  }, [token, selectedBoard, projectId]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!token || !projectId) return;
    setSubmitting(true);
    setSubmitError('');
    const res = await boardsApi.create(
      { name: form.name, type: form.type, project: projectId },
      token
    );
    setSubmitting(false);
    if (res.success) {
      setModal(false);
      setForm({ name: '', type: 'Kanban', project: projectId });
      loadBoardList();
    } else setSubmitError(res.message ?? 'Failed');
  }

  const defaultColumns: Board['columns'] = DEFAULT_STATUS_NAMES.map((name, order) => ({ name, statusId: name, order }));

  const columns = selectedBoard?.columns?.length
    ? [...selectedBoard.columns].sort((a, b) => a.order - b.order)
    : defaultColumns;

  const boardDragIssue = boardDragId ? boardIssues.find((i) => i._id === boardDragId) : undefined;

  const getTypeMeta = (name: string) => project?.issueTypes?.find((t) => t.name === name);
  const getPriorityMeta = (name: string) => project?.priorities?.find((p) => p.name === name);
  const getStatusMeta = (name: string) => project?.statuses?.find((s) => s.name === name);

  const rankHint = useRankHint();

  const boardSensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
    useSensor(KeyboardSensor)
  );

  async function handleToggleWatch(issueId: string) {
    if (!token) return;
    setWatchingLoadingId(issueId);
    const currentlyWatching = watchingStatus[issueId] ?? false;
    const res = currentlyWatching
      ? await issuesApi.unwatch(issueId, token)
      : await issuesApi.watch(issueId, token);
    setWatchingLoadingId(null);
    if (res.success) {
      setWatchingStatus((prev) => ({ ...prev, [issueId]: !currentlyWatching }));
    }
  }

  const columnStatuses = (col: Board['columns'][number]) =>
    col.visibleStatuses && col.visibleStatuses.length > 0 ? col.visibleStatuses : [col.statusId];

  const priorityOrder = [...(project?.priorities ?? [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).map((p) => p.name);
  const lanesFor = (issues: Issue[]) => buildLanes(issues, swimlane, priorityOrder);

  async function handleBoardDragEnd(ev: DragEndEvent) {
    setBoardError(null);
    const drop = rankDrop(ev);
    if (!drop || !token) return;
    const issueId = String(ev.active.id);
    const issue = boardIssues.find((i) => i._id === issueId);
    if (!issue) return;
    // Dropped on a card: into that card's column (and row), before or after it. Dropped on a column: to its status.
    const target = 'target' in drop ? boardIssues.find((i) => i._id === drop.target) : undefined;
    if ('target' in drop && !target) return;
    const cell = 'area' in drop ? parseLaneCellId(drop.area) : null;
    const areaStatus = cell ? cell.statusId : 'area' in drop ? drop.area : '';
    const column = target
      ? columns.find((c) => columnStatuses(c).includes(target.status))
      : columns.find((c) => c.statusId === areaStatus);
    if (!column) return;
    const statusChanged = !columnStatuses(column).includes(issue.status);
    // Into another swimlane: the row's field changes too (assignee, parent or priority).
    const toLane = swimlane === 'none' ? null : target ? laneKeyOf(target, swimlane) : cell?.laneKey ?? null;
    const laneChange = toLane != null && toLane !== laneKeyOf(issue, swimlane) ? lanePatch(swimlane, toLane) : null;
    if (!statusChanged && !target && !laneChange) return;
    const patch: Record<string, unknown> = {
      ...(statusChanged ? { status: column.statusId, boardColumn: column.statusId } : {}),
      ...(laneChange ?? {}),
    };
    // Shown at once; the saved issue replaces it (it carries the new assignee or parent).
    const localPatch: Partial<Issue> = { ...(patch as Partial<Issue>) };
    if (laneChange && 'assignee' in laneChange) {
      const lane = lanesFor(boardIssues).find((l) => l.key === toLane);
      localPatch.assignee = laneChange.assignee ? lane?.issues[0]?.assignee : undefined;
    }
    if (laneChange && 'parent' in laneChange) {
      const lane = lanesFor(boardIssues).find((l) => l.key === toLane);
      localPatch.parent = laneChange.parent ? lane?.issues[0]?.parent : undefined;
    }
    setBoardUpdatingId(issueId);
    setBoardIssues((prev) =>
      target && 'target' in drop
        ? moveInList(prev, issueId, target._id, drop.place, localPatch)
        : prev.map((i) => (i._id === issueId ? { ...i, ...localPatch } : i))
    );
    let failed: string | null = null;
    setBoardNotice('');
    if (statusChanged || laneChange) {
      const res = await issuesApi.update(
        issueId,
        { ...(patch as Parameters<typeof issuesApi.update>[1]), ...(statusChanged && selectedBoard ? { wipBoard: selectedBoard._id } : {}) },
        token
      );
      if (!res.success || !res.data) failed = res.message || 'Failed to update the issue';
      else {
        const saved = res.data;
        setBoardIssues((prev) => prev.map((i) => (i._id === issueId ? { ...i, assignee: saved.assignee, parent: saved.parent, priority: saved.priority, status: saved.status } : i)));
        if (saved.wipWarning) {
          setBoardNotice(`"${saved.wipWarning.column}" is over its limit: ${saved.wipWarning.count} cards for a limit of ${saved.wipWarning.limit}.`);
        }
      }
    }
    if (!failed && target && 'target' in drop) {
      const res = await issuesApi.rank(issueId, rankMove(target._id, drop.place), token);
      if (!res.success) failed = res.message || 'Could not reorder the issue';
    }
    setBoardUpdatingId(null);
    if (failed) {
      setBoardError(failed);
      loadBoardIssues();
    }
  }

  function openConfigModal() {
    if (!selectedBoard) return;
    const baseColumns = selectedBoard.columns?.length
      ? [...selectedBoard.columns].sort((a, b) => a.order - b.order)
      : defaultColumns;
    setConfigColumns(
      baseColumns.map((col, index) => ({
        ...col,
        visibleStatuses:
          col.visibleStatuses && col.visibleStatuses.length > 0
            ? [...col.visibleStatuses]
            : [col.statusId],
        order: index,
      }))
    );
    setConfigSwimlane(selectedBoard.swimlane ?? 'none');
    setConfigError('');
    setConfigModal(true);
  }

  function updateConfigLimit(index: number, key: 'wipMin' | 'wipMax', value: string) {
    const n = value.trim() === '' ? null : Math.max(0, Math.floor(Number(value)));
    setConfigColumns((prev) => prev.map((col, i) => (i === index ? { ...col, [key]: Number.isFinite(n as number) ? n : null } : col)));
  }

  function updateConfigColumn(index: number, key: 'name' | 'statusId', value: string) {
    setConfigColumns((prev) =>
      prev.map((col, i) => (i === index ? { ...col, [key]: value, order: i } : col))
    );
  }

  function moveConfigColumn(index: number, direction: -1 | 1) {
    setConfigColumns((prev) => {
      const nextIndex = index + direction;
      if (nextIndex < 0 || nextIndex >= prev.length) return prev;
      const copy = [...prev];
      const temp = copy[index];
      copy[index] = copy[nextIndex];
      copy[nextIndex] = temp;
      return copy.map((col, i) => ({ ...col, order: i }));
    });
  }

  function removeConfigColumn(index: number) {
    setConfigColumns((prev) => prev.filter((_, i) => i !== index).map((col, i) => ({ ...col, order: i })));
  }

  function addConfigColumn() {
    const fallbackStatus = project?.statuses?.[0]?.name ?? '';
    setConfigColumns((prev) => [
      ...prev,
      {
        name: `Column ${prev.length + 1}`,
        statusId: fallbackStatus,
        visibleStatuses: fallbackStatus ? [fallbackStatus] : [],
        order: prev.length,
      },
    ]);
  }

  function updateConfigVisibleStatuses(index: number, statuses: string[]) {
    setConfigColumns((prev) =>
      prev.map((col, i) =>
        i === index
          ? {
              ...col,
              statusId: statuses[0] ?? '',
              visibleStatuses: statuses,
              order: i,
            }
          : col
      )
    );
  }

  async function saveBoardConfiguration() {
    if (!selectedBoard || !token) return;
    const normalized = configColumns.map((col, index) => ({
      name: col.name.trim(),
      statusId: (col.visibleStatuses && col.visibleStatuses[0]) ? col.visibleStatuses[0].trim() : col.statusId.trim(),
      visibleStatuses:
        col.visibleStatuses && col.visibleStatuses.length > 0
          ? Array.from(new Set(col.visibleStatuses.map((s) => s.trim()).filter(Boolean)))
          : [col.statusId.trim()],
      order: index,
      wipMin: col.wipMin ?? null,
      wipMax: col.wipMax ?? null,
    }));
    if (normalized.length === 0) {
      setConfigError('Add at least one column.');
      return;
    }
    if (normalized.some((col) => !col.name || !col.statusId || !col.visibleStatuses.length)) {
      setConfigError('Column name and at least one status are required.');
      return;
    }

    const statusUsage = new Map<string, number>();
    for (const col of normalized) {
      for (const status of col.visibleStatuses) {
        statusUsage.set(status, (statusUsage.get(status) ?? 0) + 1);
      }
    }
    const duplicatedStatuses = Array.from(statusUsage.entries())
      .filter(([, count]) => count > 1)
      .map(([status]) => status);
    if (duplicatedStatuses.length > 0) {
      setConfigError('Each status can only be assigned to one column.');
      return;
    }
    if (normalized.some((col) => col.wipMax === 0)) {
      setConfigError('A column\'s maximum must be at least 1. Leave it empty for no limit.');
      return;
    }
    if (normalized.some((col) => col.wipMin != null && col.wipMax != null && col.wipMin > col.wipMax)) {
      setConfigError('A column\'s minimum can\'t be more than its maximum.');
      return;
    }

    setConfigSaving(true);
    setConfigError('');
    const res = await boardsApi.update(selectedBoard._id, { columns: normalized, swimlane: configSwimlane }, token);
    setConfigSaving(false);

    if (!res.success || !res.data) {
      setConfigError(res.message ?? 'Failed to save board configuration');
      return;
    }

    setSelectedBoard(res.data);
    setBoards((prev) => prev.map((board) => (board._id === res.data!._id ? res.data! : board)));
    // People who follow the board's default see the new swimlanes.
    setView((prev) => (prev ? { ...prev, boardSwimlane: res.data!.swimlane ?? 'none', swimlane: prev.mine ?? res.data!.swimlane ?? 'none' } : prev));
    setConfigModal(false);
  }

  return (
    <div className="p-8 animate-fade-in">
      <div className="w-full px-4 sm:px-6 lg:px-8">
        <div className="flex items-center justify-between mb-6">
          <h1 className="text-xl font-semibold text-[color:var(--text-primary)]">Boards</h1>
          <button
            type="button"
            onClick={() => {
              setForm({ name: '', type: 'Kanban', project: projectId ?? '' });
              setSubmitError('');
              setModal(true);
            }}
            className="px-3 py-1.5 rounded-md border border-[color:var(--border-subtle)] text-xs text-[color:var(--text-primary)] hover:bg-[color:var(--bg-surface)] transition"
          >
            New board
          </button>
        </div>

        {selectedBoard ? (
          <div className="mb-6">
            <button
              type="button"
              onClick={() => selectBoard(null)}
              className="text-xs text-[color:var(--text-muted)] hover:text-[color:var(--text-primary)]"
            >
              ← All boards
            </button>
            <div className="mt-2 flex items-center justify-between gap-3">
              <h2 className="text-lg font-semibold text-[color:var(--text-primary)]">
                {selectedBoard.name}
                <span className="ml-2 text-xs font-normal text-[color:var(--text-muted)]">{selectedBoard.type}</span>
              </h2>
              <div className="flex items-center gap-2">
                <PinButton type="board" id={selectedBoard._id} />
                <label htmlFor="board-swimlanes" className="text-xs text-[color:var(--text-muted)]">Swimlanes</label>
                <select
                  id="board-swimlanes"
                  value={view?.mine ?? ''}
                  onChange={(e) => saveView({ swimlane: (e.target.value || null) as BoardSwimlane | null })}
                  className="px-2 py-1.5 rounded-md bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-xs text-[color:var(--text-primary)]"
                >
                  <option value="">Board default ({BOARD_SWIMLANE_LABEL[view?.boardSwimlane ?? selectedBoard.swimlane ?? 'none']})</option>
                  {(Object.keys(BOARD_SWIMLANE_LABEL) as BoardSwimlane[]).map((k) => (
                    <option key={k} value={k}>{BOARD_SWIMLANE_LABEL[k]}</option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={openConfigModal}
                  className="px-3 py-1.5 rounded-md border border-[color:var(--border-subtle)] text-xs text-[color:var(--text-primary)] hover:bg-[color:var(--bg-surface)] transition"
                >
                  Configure board
                </button>
                <button
                  type="button"
                  onClick={() => setDeleteOpen(true)}
                  className="px-3 py-1.5 rounded-md border border-red-500/40 text-xs text-red-300 hover:bg-[color:var(--bg-surface)] transition"
                >
                  Delete board
                </button>
              </div>
            </div>
            {isScrum && sprintsLoaded && (
              <div className="mt-3 flex flex-wrap items-center gap-3 rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-4 py-3">
                {boardSprints.length > 0 ? (
                  <>
                    <label className="text-xs text-[color:var(--text-muted)]" htmlFor="board-sprint">Sprint</label>
                    <select
                      id="board-sprint"
                      value={sprintId ?? ''}
                      onChange={(e) => setSprintId(e.target.value || null)}
                      className="px-2 py-1.5 rounded-md bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-xs text-[color:var(--text-primary)]"
                    >
                      {boardSprints.map((sp) => (
                        <option key={sp._id} value={sp._id}>
                          {sp.name} ({sp.status === 'active' ? 'active' : 'planned'})
                        </option>
                      ))}
                    </select>
                    {currentSprint && (
                      <span className="text-xs text-[color:var(--text-muted)]">
                        {sprintDates(currentSprint)}
                        {currentSprint.status === 'planned' ? ' · not started — start it from Sprints' : ''}
                      </span>
                    )}
                    {currentSprint?.goal && (
                      <span className="basis-full text-xs text-[color:var(--text-primary)]" title="Sprint goal">
                        <span className="text-[color:var(--text-muted)]">Goal: </span>
                        {currentSprint.goal}
                      </span>
                    )}
                  </>
                ) : (
                  <span className="text-xs text-[color:var(--text-muted)]">
                    No active or planned sprint on this board. Create one to plan work here.
                  </span>
                )}
                <Link
                  to={`/projects/${projectId}/sprints`}
                  className="ml-auto text-xs text-[color:var(--text-muted)] hover:text-[color:var(--text-primary)]"
                >
                  Manage sprints →
                </Link>
                <Link
                  to={`/projects/${projectId}/backlog`}
                  className="text-xs text-[color:var(--text-muted)] hover:text-[color:var(--text-primary)]"
                >
                  Backlog →
                </Link>
              </div>
            )}
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <IssueSearchInput value={boardSearch} onSearch={setBoardSearch} className="w-full sm:w-80" />
              {boardSearch && (
                <span className="text-xs text-[color:var(--text-muted)]" role="status">
                  {boardIssues.length === 0
                    ? `No issues on this board match “${boardSearch}”.`
                    : `${boardIssues.length} issue${boardIssues.length === 1 ? '' : 's'} match “${boardSearch}”.`}
                </span>
              )}
            </div>
          </div>
        ) : null}

        {notice && !selectedBoard && <p className="mb-4 text-xs text-[color:var(--text-muted)]">{notice}</p>}

        {selectedBoard ? (
          <div className="space-y-2">
            {boardError && (
              <p className="text-sm text-red-400" role="alert">
                {boardError}
              </p>
            )}
            {boardNotice && (
              <p className="text-sm text-amber-600 dark:text-amber-400" role="status">
                {boardNotice}
              </p>
            )}
            <DndContext
              sensors={boardSensors}
              collisionDetection={preferIssueTargets}
              onDragStart={({ active }) => setBoardDragId(String(active.id))}
              onDragMove={rankHint.onDragMove}
              onDragOver={rankHint.onDragOver}
              onDragEnd={async (ev) => {
                setBoardDragId(null);
                rankHint.clear();
                await handleBoardDragEnd(ev);
              }}
              onDragCancel={() => {
                setBoardDragId(null);
                rankHint.clear();
              }}
            >
              <RankHintContext.Provider value={rankHint.hint}>
              {swimlane !== 'none' ? (
                <KanbanScrollArea>
                  <div className="space-y-3">
                    <div className="flex gap-3">
                      {columns.map((col) => {
                        const count = boardIssues.filter((i) => columnStatuses(col).includes(i.status)).length;
                        return (
                          <div key={col.statusId} className="w-72 shrink-0 rounded-xl overflow-hidden border border-[color:var(--border-subtle)]">
                            <ColumnHeader name={col.name} count={count} wipMin={col.wipMin} wipMax={col.wipMax} getStatusMeta={getStatusMeta} />
                          </div>
                        );
                      })}
                    </div>
                    {lanesFor(boardIssues).map((lane) => {
                      const isCollapsed = collapsed.has(lane.key);
                      return (
                        <section key={lane.key} aria-label={`Swimlane ${lane.label}`}>
                          <button
                            type="button"
                            aria-expanded={!isCollapsed}
                            onClick={() => toggleLane(lane.key)}
                            className="mb-1.5 flex items-center gap-2 text-xs font-medium text-[color:var(--text-primary)] hover:text-[color:var(--accent)]"
                          >
                            <span aria-hidden>{isCollapsed ? '▸' : '▾'}</span>
                            {lane.label}
                            <span className="font-normal text-[color:var(--text-muted)]">
                              {lane.issues.length} issue{lane.issues.length === 1 ? '' : 's'}
                            </span>
                          </button>
                          {!isCollapsed && (
                            <div className="flex gap-3">
                              {columns.map((col) => (
                                <LaneCell key={col.statusId} id={laneCellId(lane.key, col.statusId)}>
                                  {lane.issues
                                    .filter((i) => columnStatuses(col).includes(i.status))
                                    .map((issue) => (
                                      <BoardCard
                                        key={issue._id}
                                        issue={issue}
                                        projectId={projectId!}
                                        getIssueKeyFn={getIssueKey}
                                        getTypeMeta={getTypeMeta}
                                        getPriorityMeta={getPriorityMeta}
                                        isUpdating={boardUpdatingId === issue._id}
                                        watching={watchingStatus[issue._id]}
                                        watchingLoading={watchingLoadingId === issue._id}
                                        onToggleWatch={() => handleToggleWatch(issue._id)}
                                      />
                                    ))}
                                </LaneCell>
                              ))}
                            </div>
                          )}
                        </section>
                      );
                    })}
                    {boardIssues.length === 0 && (
                      <p className="text-xs text-[color:var(--text-muted)]">No issues on this board yet.</p>
                    )}
                  </div>
                </KanbanScrollArea>
              ) : (
              <KanbanScrollArea>
                {columns.map((col) => {
                  const visibleStatuses =
                    col.visibleStatuses && col.visibleStatuses.length > 0
                      ? col.visibleStatuses
                      : [col.statusId];
                  const colIssues = boardIssues.filter((i) => visibleStatuses.includes(i.status));
                  return (
                    <BoardColumn
                      key={col.statusId}
                      statusId={col.statusId}
                      name={col.name}
                      count={colIssues.length}
                      wipMin={col.wipMin}
                      wipMax={col.wipMax}
                      getStatusMeta={getStatusMeta}
                    >
                      {colIssues.map((issue) => (
                        <BoardCard
                          key={issue._id}
                          issue={issue}
                          projectId={projectId!}
                          getIssueKeyFn={getIssueKey}
                          getTypeMeta={getTypeMeta}
                          getPriorityMeta={getPriorityMeta}
                          isUpdating={boardUpdatingId === issue._id}
                          watching={watchingStatus[issue._id]}
                          watchingLoading={watchingLoadingId === issue._id}
                          onToggleWatch={() => handleToggleWatch(issue._id)}
                        />
                      ))}
                    </BoardColumn>
                  );
                })}
              </KanbanScrollArea>
              )}
              </RankHintContext.Provider>
              <DragOverlay dropAnimation={null}>
                {boardDragIssue ? (
                  <KanbanDragPreview
                    issueKey={getIssueKey(boardDragIssue)}
                    title={boardDragIssue.title}
                  />
                ) : null}
              </DragOverlay>
            </DndContext>
          </div>
        ) : (
          <>
            {loading ? (
              <div className="text-[color:var(--text-muted)] text-sm animate-pulse">Loading…</div>
            ) : boards.length === 0 ? (
              <div className="text-center py-12 rounded-2xl bg-[color:var(--bg-surface)] border border-[color:var(--border-subtle)] text-[color:var(--text-muted)] text-sm">
                No boards in this project. Create one above.
              </div>
            ) : (
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {boards.map((b) => (
                  <button
                    key={b._id}
                    type="button"
                    onClick={() => {
                      setNotice('');
                      selectBoard(b);
                    }}
                    className="p-6 rounded-2xl bg-[color:var(--bg-surface)] border border-[color:var(--border-subtle)] hover:bg-[color:var(--bg-elevated)] text-left transition animate-fade-in"
                  >
                    <span className="inline-flex items-center justify-center w-7 h-7 rounded-full border border-[color:var(--border-subtle)] text-xs">
                      {b.type === 'Scrum' ? 'SP' : 'BD'}
                    </span>
                    <h3 className="font-semibold mt-2">{b.name}</h3>
                    <p className="text-[color:var(--text-muted)] text-xs mt-0.5">
                      {b.type} · {typeof b.project === 'object' ? b.project.name : ''}
                    </p>
                    {b.type === 'Scrum' && (
                      <p className="text-xs mt-2 text-[color:var(--text-muted)]">
                        {b.activeSprint ? (
                          <>Active sprint: <span className="text-[color:var(--text-primary)]">{b.activeSprint.name}</span></>
                        ) : (
                          'No active sprint'
                        )}
                        {` · ${b.sprintCount ?? 0} sprint${(b.sprintCount ?? 0) === 1 ? '' : 's'}`}
                      </p>
                    )}
                  </button>
                ))}
              </div>
            )}
          </>
        )}
      </div>

      {modal &&
        createPortal(
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm animate-fade-in p-4"
            onClick={() => setModal(false)}
          >
            <div
              className="w-full max-w-md bg-[color:var(--bg-elevated)] border border-[color:var(--border-subtle)] rounded-2xl p-6 shadow-xl animate-scale-in"
              onClick={(e) => e.stopPropagation()}
            >
              <h2 className="text-sm font-semibold text-[color:var(--text-primary)] mb-3">New board</h2>
              <form onSubmit={handleSubmit} className="space-y-3">
                {submitError && <p className="text-xs text-red-400">{submitError}</p>}
                <div>
                  <label className="block text-xs font-medium text-[color:var(--text-primary)] mb-1">Name</label>
                  <input
                    type="text"
                    value={form.name}
                    onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                    required
                    className="w-full px-3 py-1.5 rounded-md bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-[color:var(--text-primary)] text-xs focus:outline-none focus:ring-1 focus:ring-[color:var(--accent)]/40"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[color:var(--text-primary)] mb-1">Type</label>
                  <select
                    value={form.type}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, type: e.target.value as 'Kanban' | 'Scrum' }))
                    }
                    className="w-full px-3 py-1.5 rounded-md bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-[color:var(--text-primary)] text-xs focus:outline-none focus:ring-1 focus:ring-[color:var(--accent)]/40"
                  >
                    <option value="Kanban">Kanban</option>
                    <option value="Scrum">Scrum</option>
                  </select>
                </div>
                <div className="flex gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => setModal(false)}
                    className="px-3 py-1.5 rounded-md border border-[color:var(--border-subtle)] text-xs text-[color:var(--text-muted)] hover:bg-[color:var(--bg-page)]"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={submitting}
                    className="px-3 py-1.5 rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] text-xs text-[color:var(--text-primary)] hover:bg-[color:var(--bg-surface)] disabled:opacity-50"
                  >
                    {submitting ? 'Creating…' : 'Create'}
                  </button>
                </div>
              </form>
            </div>
          </div>,
          document.body
        )}

      <ConfirmModal
        open={deleteOpen}
        title="Delete board"
        message={
          selectedBoard ? (
            <span>
              Delete <strong>{selectedBoard.name}</strong>? Issues are not affected.
              {selectedBoard.type === 'Scrum' && (selectedBoard.sprintCount ?? boardSprints.length) > 0
                ? ' Its sprints move to the project’s next Scrum board; if there is none, the board can’t be deleted.'
                : ''}
            </span>
          ) : (
            ''
          )
        }
        confirmLabel="Delete board"
        onConfirm={confirmDeleteBoard}
        onCancel={() => setDeleteOpen(false)}
      />

      {configModal &&
        createPortal(
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm animate-fade-in p-4"
            onClick={() => {
              if (configSaving) return;
              setConfigModal(false);
            }}
          >
            <div
              className="w-full max-w-2xl bg-[color:var(--bg-elevated)] border border-[color:var(--border-subtle)] rounded-2xl p-6 shadow-xl animate-scale-in"
              onClick={(e) => e.stopPropagation()}
            >
              <h2 className="text-sm font-semibold text-[color:var(--text-primary)] mb-3">
                Configure board columns
              </h2>
              {configError && <p className="text-xs text-red-400 mb-3">{configError}</p>}
              <div className="space-y-2 max-h-[50vh] overflow-y-auto pr-1">
                {configColumns.map((col, index) => {
                  const allStatusNames = (project?.statuses ?? []).map((status) => status.name);
                  const selectedForThisColumn =
                    col.visibleStatuses && col.visibleStatuses.length > 0
                      ? col.visibleStatuses
                      : col.statusId
                      ? [col.statusId]
                      : [];

                  const usedInOtherColumns = new Set<string>();
                  configColumns.forEach((c, i) => {
                    if (i === index) return;
                    const vs =
                      c.visibleStatuses && c.visibleStatuses.length > 0
                        ? c.visibleStatuses
                        : c.statusId
                        ? [c.statusId]
                        : [];
                    vs.forEach((s) => usedInOtherColumns.add(s));
                  });

                  const optionsForThisColumn = allStatusNames.filter(
                    (name) => selectedForThisColumn.includes(name) || !usedInOtherColumns.has(name)
                  );

                  return (
                    <div
                      key={`${col.statusId}-${index}`}
                      className="grid grid-cols-12 gap-2 items-center rounded-lg border border-[color:var(--border-subtle)] p-2"
                    >
                      <div className="col-span-4">
                        <input
                          type="text"
                          value={col.name}
                          onChange={(e) => updateConfigColumn(index, 'name', e.target.value)}
                          className="w-full px-2 py-1.5 rounded-md bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-[color:var(--text-primary)] text-xs focus:outline-none focus:ring-1 focus:ring-[color:var(--accent)]/40"
                          placeholder="Column name"
                        />
                      </div>
                      <div className="col-span-5">
                        <StatusMultiSelect
                          selected={selectedForThisColumn}
                          options={optionsForThisColumn}
                          onChange={(values) => updateConfigVisibleStatuses(index, values)}
                        />
                      </div>
                      <div className="col-span-3 flex justify-end gap-1">
                        <button
                          type="button"
                          onClick={() => moveConfigColumn(index, -1)}
                          disabled={index === 0}
                          className="px-2 py-1 rounded border border-[color:var(--border-subtle)] text-xs disabled:opacity-40"
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          onClick={() => moveConfigColumn(index, 1)}
                          disabled={index === configColumns.length - 1}
                          className="px-2 py-1 rounded border border-[color:var(--border-subtle)] text-xs disabled:opacity-40"
                        >
                          ↓
                        </button>
                        <button
                          type="button"
                          onClick={() => removeConfigColumn(index)}
                          className="px-2 py-1 rounded border border-red-500/40 text-xs text-red-300"
                        >
                          Remove
                        </button>
                      </div>
                      <div className="col-span-12 flex flex-wrap items-center gap-2 text-xs text-[color:var(--text-muted)]">
                        <span>Work in progress</span>
                        <label className="inline-flex items-center gap-1">
                          min
                          <input
                            type="number"
                            min={0}
                            aria-label={`Minimum cards in ${col.name || 'column'}`}
                            value={col.wipMin ?? ''}
                            onChange={(e) => updateConfigLimit(index, 'wipMin', e.target.value)}
                            className="w-16 px-2 py-1 rounded-md bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-[color:var(--text-primary)]"
                          />
                        </label>
                        <label className="inline-flex items-center gap-1">
                          max
                          <input
                            type="number"
                            min={1}
                            aria-label={`Maximum cards in ${col.name || 'column'}`}
                            value={col.wipMax ?? ''}
                            onChange={(e) => updateConfigLimit(index, 'wipMax', e.target.value)}
                            className="w-16 px-2 py-1 rounded-md bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-[color:var(--text-primary)]"
                          />
                        </label>
                        <span>Empty means no limit.</span>
                      </div>
                    </div>
                  );
                })}
              </div>
              <p className="mt-3 text-xs text-[color:var(--text-muted)]">
                Moving a card into a column at its maximum is {project?.rulesEnforcementMode === 'log' ? 'allowed with a warning' : 'blocked'}, following the project&apos;s rules mode.
              </p>
              <div className="mt-3 flex items-center gap-2">
                <label htmlFor="config-swimlane" className="text-xs text-[color:var(--text-primary)]">Default swimlanes for everyone</label>
                <select
                  id="config-swimlane"
                  value={configSwimlane}
                  onChange={(e) => setConfigSwimlane(e.target.value as BoardSwimlane)}
                  className="px-2 py-1.5 rounded-md bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-xs text-[color:var(--text-primary)]"
                >
                  {(Object.keys(BOARD_SWIMLANE_LABEL) as BoardSwimlane[]).map((k) => (
                    <option key={k} value={k}>{BOARD_SWIMLANE_LABEL[k]}</option>
                  ))}
                </select>
              </div>
              <div className="mt-3">
                <button
                  type="button"
                  onClick={addConfigColumn}
                  className="px-3 py-1.5 rounded-md border border-[color:var(--border-subtle)] text-xs text-[color:var(--text-primary)] hover:bg-[color:var(--bg-page)]"
                >
                  Add column
                </button>
              </div>
              <div className="flex gap-2 pt-4">
                <button
                  type="button"
                  onClick={() => setConfigModal(false)}
                  disabled={configSaving}
                  className="px-3 py-1.5 rounded-md border border-[color:var(--border-subtle)] text-xs text-[color:var(--text-muted)] hover:bg-[color:var(--bg-page)] disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={saveBoardConfiguration}
                  disabled={configSaving}
                  className="px-3 py-1.5 rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] text-xs text-[color:var(--text-primary)] hover:bg-[color:var(--bg-surface)] disabled:opacity-50"
                >
                  {configSaving ? 'Saving…' : 'Save configuration'}
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}
