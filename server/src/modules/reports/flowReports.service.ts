/**
 * Flow reports for Kanban and support-style work (AUT-128): cumulative flow by status, cycle and lead time with
 * percentiles, weekly throughput and ageing work in progress, for a project or one of its boards.
 *
 * Each issue's path through the statuses is rebuilt from its status history (the first change's "from" status is
 * where it started; without history it has been in its current status since it was created).
 * - Lead time: created → done (the last move into a closed status).
 * - Cycle time: first move into a started status → done. Started statuses are the open ones after the "to do"
 *   group: not closed, not the project's default or first status, and not named like Backlog, To do, Open, New,
 *   Ready or Selected for development.
 * - Throughput: issues done per week (weeks start on Monday, UTC).
 * - Ageing WIP: open issues in a started status, by days in their current status and since they started.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { Issue } from '../issues/issue.model';
import { IssueHistory } from '../issues/issueHistory.model';
import { Project } from '../projects/project.model';
import { Board } from '../boards/board.model';
import { isClosedStatus } from '../projects/statusClassification';

const DAY = 86_400_000;
const TODO_NAME = /^(backlog|to ?do|open|new|ready|selected for development|selected)$/i;

export interface FlowFilters {
  from?: string;
  to?: string;
  board?: string;
  type?: string[];
  label?: string[];
  assignee?: string[];
}

const startOfUtcDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
const dayKey = (d: Date) => d.toISOString().slice(0, 10);
const weekStart = (d: Date) => {
  const day = startOfUtcDay(d);
  return new Date(day.getTime() - ((day.getUTCDay() + 6) % 7) * DAY);
};
const round1 = (n: number) => Math.round(n * 10) / 10;

/** Nearest-rank percentile of sorted values. */
export function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

function parseDay(s: string | undefined, fallback: Date): Date {
  if (!s) return fallback;
  const d = new Date(`${s.slice(0, 10)}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime())) throw new ApiError(400, 'Dates must be YYYY-MM-DD');
  return d;
}

export async function getFlowReport(projectId: string, filters: FlowFilters = {}, now = new Date()) {
  const project = await Project.findById(projectId).select('name key statuses defaultStatusId').lean();
  if (!project) throw new ApiError(404, 'Project not found');
  const today = startOfUtcDay(now);
  const to = parseDay(filters.to, today);
  const from = parseDay(filters.from, new Date(to.getTime() - 89 * DAY));
  if (to < from) throw new ApiError(400, 'The end of the range must be after its start');
  if ((to.getTime() - from.getTime()) / DAY > 366) throw new ApiError(400, 'Choose a range of a year or less');

  const allStatuses = [...(project.statuses ?? [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  let statuses = allStatuses;
  let boardName: string | null = null;
  if (filters.board) {
    if (!mongoose.Types.ObjectId.isValid(filters.board)) throw new ApiError(400, 'Unknown board');
    const board = await Board.findOne({ _id: filters.board, project: projectId }).lean();
    if (!board) throw new ApiError(404, 'Board not found');
    boardName = board.name;
    const ids = new Set(board.columns.flatMap((c) => [c.statusId, ...(c.visibleStatuses ?? [])]));
    statuses = allStatuses.filter((s) => ids.has(s.id) || ids.has(s.name));
  }
  const names = statuses.map((s) => s.name);
  const closed = new Set(allStatuses.filter((s) => isClosedStatus(s.name, allStatuses)).map((s) => s.name));
  const firstOpen = allStatuses.find((s) => !closed.has(s.name));
  const defaultStatus = allStatuses.find((s) => s.id === project.defaultStatusId);
  const started = new Set(
    allStatuses
      .filter((s) => !closed.has(s.name) && s.name !== firstOpen?.name && s.name !== defaultStatus?.name && !TODO_NAME.test(s.name.trim()))
      .map((s) => s.name)
  );

  const match: Record<string, unknown> = { project: new mongoose.Types.ObjectId(projectId) };
  if (filters.type?.length) match.type = { $in: filters.type };
  if (filters.label?.length) match.labels = { $in: filters.label };
  if (filters.assignee?.length) {
    const ids = filters.assignee.filter((a) => a !== 'unassigned' && mongoose.Types.ObjectId.isValid(a)).map((a) => new mongoose.Types.ObjectId(a));
    const or: Record<string, unknown>[] = [];
    if (ids.length) or.push({ assignee: { $in: ids } });
    if (filters.assignee.includes('unassigned')) or.push({ assignee: null });
    if (or.length) match.$or = or;
  }
  // On a board, only issues whose status is on the board.
  if (filters.board) match.status = { $in: names };
  const issues = await Issue.find(match).select('key title type status assignee createdAt').populate('assignee', 'name').lean();
  const history = issues.length
    ? await IssueHistory.find({ issue: { $in: issues.map((i) => i._id) }, action: 'field_change', field: 'status' })
        .select('issue fromValue toValue createdAt activityAt')
        .sort({ createdAt: 1 })
        .lean()
    : [];
  const moves = new Map<string, Array<{ at: Date; from: string; to: string }>>();
  for (const h of history) {
    const list = moves.get(String(h.issue)) ?? [];
    list.push({ at: (h.activityAt as Date | undefined) ?? (h.createdAt as Date), from: String(h.fromValue ?? ''), to: String(h.toValue ?? '') });
    moves.set(String(h.issue), list);
  }

  type Path = { segments: Array<{ status: string; at: Date }> };
  const paths = new Map<string, Path>();
  for (const i of issues) {
    const m = (moves.get(String(i._id)) ?? []).sort((a, b) => a.at.getTime() - b.at.getTime());
    const created = new Date(i.createdAt as Date);
    const segments = [{ status: m[0]?.from || String(i.status ?? ''), at: created }];
    for (const mv of m) segments.push({ status: mv.to, at: mv.at < created ? created : mv.at });
    paths.set(String(i._id), { segments });
  }
  const statusAt = (p: Path, t: number): string | null => {
    let s: string | null = null;
    for (const seg of p.segments) {
      if (seg.at.getTime() <= t) s = seg.status;
      else break;
    }
    return s;
  };

  // Cumulative flow: issues in each status at the end of each day.
  const cfd: Array<{ date: string; counts: Record<string, number> }> = [];
  for (let t = from.getTime(); t <= to.getTime(); t += DAY) {
    const counts: Record<string, number> = Object.fromEntries(names.map((n) => [n, 0]));
    for (const p of paths.values()) {
      const s = statusAt(p, t + DAY - 1);
      if (s && s in counts) counts[s] += 1;
    }
    cfd.push({ date: dayKey(new Date(t)), counts });
  }

  // Finished work, lead and cycle time.
  const finished: Array<{ key: string; title: string; type: string; doneAt: string; leadDays: number; cycleDays: number | null }> = [];
  const wip: Array<{ key: string; title: string; type: string; status: string; assignee: string | null; daysInStatus: number; daysSinceStart: number }> = [];
  for (const i of issues) {
    const p = paths.get(String(i._id))!;
    const segs = p.segments;
    const current = String(i.status ?? '');
    const firstStart = segs.find((s) => started.has(s.status));
    if (closed.has(current)) {
      const lastDone = [...segs].reverse().find((s, idx, arr) => closed.has(s.status) && !closed.has(arr[idx + 1]?.status ?? ''));
      const doneAt = lastDone?.at ?? new Date(i.createdAt as Date);
      if (doneAt.getTime() < from.getTime() || doneAt.getTime() >= to.getTime() + DAY) continue;
      const created = new Date(i.createdAt as Date).getTime();
      finished.push({
        key: i.key ?? String(i._id),
        title: i.title,
        type: i.type,
        doneAt: dayKey(doneAt),
        leadDays: round1((doneAt.getTime() - created) / DAY),
        cycleDays: firstStart && firstStart.at <= doneAt ? round1((doneAt.getTime() - firstStart.at.getTime()) / DAY) : null,
      });
    } else if (started.has(current)) {
      const inCurrent = segs[segs.length - 1];
      const assignee = i.assignee as { name?: string } | null | undefined;
      wip.push({
        key: i.key ?? String(i._id),
        title: i.title,
        type: i.type,
        status: current,
        assignee: assignee && typeof assignee === 'object' ? assignee.name ?? null : null,
        daysInStatus: round1((now.getTime() - inCurrent.at.getTime()) / DAY),
        daysSinceStart: round1((now.getTime() - (firstStart?.at ?? inCurrent.at).getTime()) / DAY),
      });
    }
  }
  finished.sort((a, b) => a.doneAt.localeCompare(b.doneAt));
  const cycle = finished.map((f) => f.cycleDays).filter((d): d is number => d != null).sort((a, b) => a - b);
  const lead = finished.map((f) => f.leadDays).sort((a, b) => a - b);
  const pct = (list: number[]) => ({ p50: percentile(list, 50), p85: percentile(list, 85), p95: percentile(list, 95) });

  const weeks: Array<{ weekStart: string; done: number }> = [];
  for (let t = weekStart(from).getTime(); t <= to.getTime(); t += 7 * DAY) {
    const key = dayKey(new Date(t));
    weeks.push({ weekStart: key, done: finished.filter((f) => f.doneAt >= key && f.doneAt < dayKey(new Date(t + 7 * DAY))).length });
  }

  const cycleP85 = pct(cycle).p85;
  wip.sort((a, b) => b.daysInStatus - a.daysInStatus);
  return {
    project: { id: projectId, name: project.name, key: project.key },
    board: filters.board ? { id: filters.board, name: boardName } : null,
    from: dayKey(from),
    to: dayKey(to),
    statuses: statuses.map((s) => ({ name: s.name, closed: closed.has(s.name), started: started.has(s.name), color: (s as { color?: string }).color })),
    cumulativeFlow: cfd,
    cycleTime: { ...pct(cycle), count: cycle.length },
    leadTime: { ...pct(lead), count: lead.length },
    finished,
    throughput: weeks,
    ageingWip: wip.map((w) => ({ ...w, beyondP85: cycleP85 != null && w.daysSinceStart > cycleP85 })),
  };
}
