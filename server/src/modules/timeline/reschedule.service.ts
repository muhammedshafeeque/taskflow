/**
 * Dependency-aware rescheduling (AUT-130).
 *
 * For "A blocks B" with a lag of L working days, B may start on the first working day after A ends, moved by L
 * working days (a negative lag is a lead: B may start before A ends). An issue's dates are its start and due date;
 * one missing takes the other. Working days follow the assignee's shift calendar (their own or their team's
 * shift, else the company weekend), and company holidays (those for every location, not optional) are skipped.
 * A shift keeps the issue's length in working days.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { Issue } from '../issues/issue.model';
import { IssueLink } from '../issues/issueLink.model';
import { Project } from '../projects/project.model';
import { HrmsEmployee } from '../hrms/models/hrmsEmployee.model';
import { HrmsHoliday } from '../hrms/models/hrmsPolicy.model';
import { loadShiftCalendar, type ShiftCalendar } from '../hrms/shiftCalendar';
import { recordFieldChanges } from '../issues/issueHistory.service';
import { normalizeSchedulingDependencies } from './timelineDependencies';

const DAY = 86_400_000;
const dayKey = (t: number) => new Date(t).toISOString().slice(0, 10);
const toDay = (d: Date | string | null | undefined): number | null => (d ? Date.parse(`${new Date(d).toISOString().slice(0, 10)}T00:00:00.000Z`) : null);

export interface Edge {
  from: string;
  to: string;
  lagDays: number;
  linkId: string;
}

type Row = { id: string; key: string; title: string; start: number | null; due: number | null; employeeId: string | null };

export interface Calendar {
  isOff(employeeId: string | null, day: number): boolean;
}

/** Moves `n` working days from `day` (n > 0 forward, n < 0 back, 0 = itself). */
export function addWorkingDays(cal: Calendar, employeeId: string | null, day: number, n: number): number {
  let d = day;
  let left = Math.abs(n);
  const step = n >= 0 ? DAY : -DAY;
  for (let guard = 0; left > 0 && guard < 3660; guard++) {
    d += step;
    if (!cal.isOff(employeeId, d)) left -= 1;
  }
  return d;
}

/** The working day itself, or the next one. */
export function onWorkingDay(cal: Calendar, employeeId: string | null, day: number): number {
  let d = day;
  for (let guard = 0; cal.isOff(employeeId, d) && guard < 366; guard++) d += DAY;
  return d;
}

/** Working days from start to end, both included (at least 1). */
export function workingLength(cal: Calendar, employeeId: string | null, start: number, end: number): number {
  let n = 0;
  for (let d = start; d <= end; d += DAY) if (!cal.isOff(employeeId, d)) n += 1;
  return Math.max(1, n);
}

/** The earliest day the successor may start, given its predecessor's end. */
export function earliestStart(cal: Calendar, employeeId: string | null, predecessorEnd: number, lagDays: number): number {
  const next = onWorkingDay(cal, employeeId, predecessorEnd + DAY);
  return lagDays === 0 ? next : addWorkingDays(cal, employeeId, next, lagDays);
}

async function loadCalendar(workspaceId: string | null, userIds: string[], from: number, to: number): Promise<{ cal: Calendar; employeeOf: Map<string, string> }> {
  if (!workspaceId) {
    return { cal: { isOff: (_e, d) => [0, 6].includes(new Date(d).getUTCDay()) }, employeeOf: new Map() };
  }
  const orgOid = new mongoose.Types.ObjectId(workspaceId);
  const employees = userIds.length ? await HrmsEmployee.find({ taskflowOrganizationId: orgOid, userId: { $in: userIds } }).select('userId').lean() : [];
  const employeeOf = new Map(employees.map((e) => [String(e.userId), String(e._id)]));
  const [shifts, holidays]: [ShiftCalendar, Array<{ date: Date }>] = await Promise.all([
    loadShiftCalendar(orgOid, employees.map((e) => e._id), new Date(from - 400 * DAY), new Date(to + 800 * DAY)),
    HrmsHoliday.find({ taskflowOrganizationId: orgOid, optional: { $ne: true }, $or: [{ location: { $in: [null, ''] } }, { location: { $exists: false } }] })
      .select('date')
      .lean() as Promise<Array<{ date: Date }>>,
  ]);
  const holidaySet = new Set(holidays.map((h) => dayKey(toDay(h.date)!)));
  return { cal: { isOff: (e, d) => holidaySet.has(dayKey(d)) || shifts.isOffDay(e ?? 'company', new Date(d)) }, employeeOf };
}

async function loadGraph(projectId: string) {
  const project = await Project.findById(projectId).select('taskflowOrganizationId').lean();
  if (!project) throw new ApiError(404, 'Project not found');
  const issues = await Issue.find({ project: projectId }).select('key title startDate dueDate assignee').lean();
  const ids = issues.map((i) => i._id);
  const links = ids.length
    ? await IssueLink.find({ linkType: { $in: ['blocks', 'is_blocked_by'] }, sourceIssue: { $in: ids }, targetIssue: { $in: ids } }).lean()
    : [];
  const idSet = new Set(ids.map(String));
  const edges: Edge[] = [];
  for (const l of links) {
    const [e] = normalizeSchedulingDependencies([{ sourceIssue: String(l.sourceIssue), targetIssue: String(l.targetIssue), linkType: l.linkType }], idSet);
    if (e) edges.push({ ...e, lagDays: (l as { lagDays?: number }).lagDays ?? 0, linkId: String(l._id) });
  }
  const dated = issues.flatMap((i) => [toDay(i.startDate), toDay(i.dueDate)]).filter((d): d is number => d != null);
  const from = dated.length ? Math.min(...dated) : Date.now();
  const to = dated.length ? Math.max(...dated) : Date.now();
  const { cal, employeeOf } = await loadCalendar(project.taskflowOrganizationId ? String(project.taskflowOrganizationId) : null, [...new Set(issues.map((i) => (i.assignee ? String(i.assignee) : '')).filter(Boolean))], from, to);
  const rows = new Map<string, Row>(
    issues.map((i) => {
      const start = toDay(i.startDate) ?? toDay(i.dueDate);
      const due = toDay(i.dueDate) ?? toDay(i.startDate);
      return [String(i._id), { id: String(i._id), key: i.key ?? String(i._id), title: i.title, start, due, employeeId: i.assignee ? employeeOf.get(String(i.assignee)) ?? null : null }];
    })
  );
  return { rows, edges, cal };
}

export interface Conflict {
  linkId: string;
  from: { id: string; key: string; end: string };
  to: { id: string; key: string; start: string };
  lagDays: number;
  earliestStart: string;
  daysEarly: number;
}

function conflictsOf(rows: Map<string, Row>, edges: Edge[], cal: Calendar): Conflict[] {
  const out: Conflict[] = [];
  for (const e of edges) {
    const a = rows.get(e.from);
    const b = rows.get(e.to);
    if (!a?.due || !b?.start) continue;
    const earliest = earliestStart(cal, b.employeeId, a.due, e.lagDays);
    if (b.start < earliest) {
      out.push({
        linkId: e.linkId,
        from: { id: a.id, key: a.key, end: dayKey(a.due) },
        to: { id: b.id, key: b.key, start: dayKey(b.start) },
        lagDays: e.lagDays,
        earliestStart: dayKey(earliest),
        daysEarly: Math.round((earliest - b.start) / DAY),
      });
    }
  }
  return out;
}

export async function getConflicts(projectId: string): Promise<Conflict[]> {
  const { rows, edges, cal } = await loadGraph(projectId);
  return conflictsOf(rows, edges, cal);
}

export interface Shift {
  id: string;
  key: string;
  title: string;
  from: { startDate: string | null; dueDate: string | null };
  to: { startDate: string; dueDate: string };
  /** The predecessor that pushed it. */
  because: string;
}

/**
 * The issues that would have to move, and where to, if `issueId` got these dates. Successors only move later,
 * never earlier, and only as far as their predecessors need; a successor of a successor moves in turn.
 */
export async function previewReschedule(projectId: string, issueId: string, change: { startDate?: string | null; dueDate?: string | null }) {
  const { rows, edges, cal } = await loadGraph(projectId);
  const root = rows.get(issueId);
  if (!root) throw new ApiError(404, 'Issue not found in this project');
  if (change.startDate !== undefined) root.start = toDay(change.startDate);
  if (change.dueDate !== undefined) root.due = toDay(change.dueDate);
  if (root.start == null) root.start = root.due;
  if (root.due == null) root.due = root.start;

  const before = new Map([...rows].map(([id, r]) => [id, { start: r.start, due: r.due }]));
  const shifts = new Map<string, Shift>();
  const queue = [issueId];
  for (let guard = 0; queue.length && guard < 5000; guard++) {
    const id = queue.shift()!;
    const pred = rows.get(id)!;
    if (pred.due == null) continue;
    for (const e of edges.filter((x) => x.from === id)) {
      const succ = rows.get(e.to);
      if (!succ || succ.start == null || e.to === issueId) continue;
      const earliest = earliestStart(cal, succ.employeeId, pred.due, e.lagDays);
      if (succ.start >= earliest) continue;
      const length = workingLength(cal, succ.employeeId, succ.start, succ.due ?? succ.start);
      const start = onWorkingDay(cal, succ.employeeId, earliest);
      succ.start = start;
      succ.due = addWorkingDays(cal, succ.employeeId, start, length - 1);
      const orig = before.get(succ.id)!;
      shifts.set(succ.id, {
        id: succ.id,
        key: succ.key,
        title: succ.title,
        from: { startDate: orig.start != null ? dayKey(orig.start) : null, dueDate: orig.due != null ? dayKey(orig.due) : null },
        to: { startDate: dayKey(succ.start), dueDate: dayKey(succ.due) },
        because: pred.key,
      });
      queue.push(succ.id);
    }
  }
  const remaining = conflictsOf(rows, edges, cal);
  return { issue: { id: root.id, key: root.key, startDate: root.start != null ? dayKey(root.start) : null, dueDate: root.due != null ? dayKey(root.due) : null }, shifts: [...shifts.values()], conflictsAfter: remaining };
}

/**
 * Saves the issue's new dates and, when `shiftDependents`, moves the dependents as the preview says (worked out
 * again here, so what is saved always follows the rules). Each change goes into the issue's history.
 */
export async function applyReschedule(
  projectId: string,
  issueId: string,
  change: { startDate?: string | null; dueDate?: string | null },
  shiftDependents: boolean,
  userId: string
) {
  const preview = await previewReschedule(projectId, issueId, change);
  const moves = [
    { id: issueId, startDate: change.startDate, dueDate: change.dueDate },
    ...(shiftDependents ? preview.shifts.map((s) => ({ id: s.id, startDate: s.to.startDate, dueDate: s.to.dueDate })) : []),
  ];
  for (const m of moves) {
    const current = await Issue.findById(m.id).select('startDate dueDate').lean();
    if (!current) continue;
    const $set: Record<string, Date> = {};
    const $unset: Record<string, 1> = {};
    const changes: Array<{ field: string; fromValue: unknown; toValue: unknown }> = [];
    for (const f of ['startDate', 'dueDate'] as const) {
      const next = m[f];
      if (next === undefined) continue;
      const prev = current[f] ? dayKey(toDay(current[f] as Date)!) : null;
      if ((next ?? null) === prev) continue;
      if (next) $set[f] = new Date(`${next}T00:00:00.000Z`);
      else $unset[f] = 1;
      changes.push({ field: f, fromValue: prev, toValue: next ?? null });
    }
    if (!changes.length) continue;
    await Issue.updateOne({ _id: m.id }, { ...(Object.keys($set).length ? { $set } : {}), ...(Object.keys($unset).length ? { $unset } : {}) });
    await recordFieldChanges(m.id, userId, changes);
  }
  return { ...preview, shifted: shiftDependents ? preview.shifts.length : 0, conflicts: await getConflicts(projectId) };
}
