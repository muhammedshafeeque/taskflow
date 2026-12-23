import { Sprint } from './sprint.model';
import { Issue } from '../issues/issue.model';
import { ProjectMember } from '../projects/projectMember.model';
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { getClosedStatusNamesForProject } from '../projects/statusClassification';
import type { HierarchyIssueRow } from '../issues/issueHierarchy.service';
import { sumLeafStoryPointsForSubset } from '../issues/issueHierarchy.service';
import { loggedMinutesByIssue, rollupRows } from '../issues/issueTime.service';
import { WorkLog } from '../workLogs/workLog.model';

export interface BurndownPoint {
  date: string; // YYYY-MM-DD
  ideal: number;
  actual: number;
}

export async function getSprintBurndown(sprintId: string, projectId: string, userId: string): Promise<BurndownPoint[]> {
  const userObjectId = new mongoose.Types.ObjectId(userId);
  const member = await ProjectMember.findOne({ project: projectId, user: userObjectId });
  if (!member) throw new ApiError(403, 'Access denied');

  const sprint = await Sprint.findById(sprintId).lean();
  if (!sprint) throw new ApiError(404, 'Sprint not found');
  if (String(sprint.project) !== String(projectId)) throw new ApiError(404, 'Sprint not found');

  const start = sprint.startDate ? new Date(sprint.startDate) : new Date(sprint.createdAt);
  const end = sprint.endDate ? new Date(sprint.endDate) : new Date(start.getTime() + 14 * 24 * 60 * 60 * 1000);
  const totalDays = Math.max(1, Math.ceil((end.getTime() - start.getTime()) / (24 * 60 * 60 * 1000)));

  const closedStatuses = await getClosedStatusNamesForProject(projectId);

  const sprintIssues = await Issue.find({ sprint: sprintId, project: projectId })
    .select('_id storyPoints status')
    .lean();
  const projectRows = await Issue.find({ project: projectId })
    .select('_id parent storyPoints status')
    .lean();
  const hierarchyRows: HierarchyIssueRow[] = projectRows.map((r) => ({
    _id: r._id as mongoose.Types.ObjectId,
    parent: r.parent as mongoose.Types.ObjectId | null | undefined,
    storyPoints: r.storyPoints as number | null | undefined,
    status: String(r.status ?? ''),
  }));
  const sprintIdSet = new Set(sprintIssues.map((i) => String(i._id)));
  const { totalSp: totalSP, completedSp } = sumLeafStoryPointsForSubset(
    hierarchyRows,
    sprintIdSet,
    closedStatuses
  );
  const currentRemainingSP = totalSP - completedSp;

  const points: BurndownPoint[] = [];
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const daysElapsed = Math.max(0, Math.floor((today.getTime() - start.getTime()) / (24 * 60 * 60 * 1000)));

  for (let d = 0; d <= totalDays; d++) {
    const date = new Date(start);
    date.setDate(date.getDate() + d);
    date.setHours(0, 0, 0, 0);
    const dateStr = date.toISOString().slice(0, 10);

    const ideal = Math.max(0, totalSP - (totalSP * d) / totalDays);
    let actual: number;
    if (d === 0) {
      actual = totalSP;
    } else if (d <= daysElapsed && daysElapsed > 0) {
      const progress = d / daysElapsed;
      actual = totalSP - (totalSP - currentRemainingSP) * progress;
    } else {
      actual = currentRemainingSP;
    }
    points.push({ date: dateStr, ideal: Math.round(ideal * 10) / 10, actual: Math.round(actual * 10) / 10 });
  }

  return points;
}

export async function getSprintVelocity(projectId: string, limit: number, userId: string): Promise<{ sprintName: string; completedSP: number }[]> {
  const userObjectId = new mongoose.Types.ObjectId(userId);
  const member = await ProjectMember.findOne({ project: projectId, user: userObjectId });
  if (!member) throw new ApiError(403, 'Access denied');

  const closedStatuses = await getClosedStatusNamesForProject(projectId);

  const completedSprints = await Sprint.find({ project: projectId, status: 'completed' })
    .sort({ endDate: -1 })
    .limit(limit)
    .lean();

  const result: { sprintName: string; completedSP: number }[] = [];
  for (const s of completedSprints) {
    const done = await Issue.aggregate([
      { $match: { sprint: s._id, project: new mongoose.Types.ObjectId(projectId), status: { $in: closedStatuses } } },
      { $group: { _id: null, sum: { $sum: { $ifNull: ['$storyPoints', 0] } } } },
    ]);
    result.push({
      sprintName: s.name,
      completedSP: done[0]?.sum ?? 0,
    });
  }
  return result;
}

export interface HoursBurndownPoint {
  date: string;
  ideal: number;
  /** Remaining hours at the end of the day; null for days still to come. */
  actual: number | null;
}

/**
 * Burndown in remaining hours (AUT-127). Today's remaining is the sprint's remaining estimate; each earlier day
 * adds back the time logged on sprint issues after it, so the line falls as work is logged and rises when
 * estimates grow. The ideal line runs from the remaining at the start to zero at the end.
 */
export async function getSprintHoursBurndown(sprintId: string, projectId: string): Promise<{ points: HoursBurndownPoint[]; originalHours: number; loggedHours: number; remainingHours: number; unestimated: number }> {
  const sprint = await Sprint.findById(sprintId).lean();
  if (!sprint || String(sprint.project) !== String(projectId)) throw new ApiError(404, 'Sprint not found');
  const DAY = 86_400_000;
  const start = new Date(sprint.startDate ?? sprint.createdAt);
  start.setUTCHours(0, 0, 0, 0);
  const end = sprint.endDate ? new Date(sprint.endDate) : new Date(start.getTime() + 14 * DAY);
  end.setUTCHours(0, 0, 0, 0);
  const rows = await Issue.find({ sprint: sprintId, project: projectId }).select('parent timeEstimateMinutes remainingEstimateMinutes').lean();
  const logged = await loggedMinutesByIssue(rows.map((r) => r._id as mongoose.Types.ObjectId));
  const totals = rollupRows(rows, logged);
  const logs = rows.length
    ? await WorkLog.find({ issue: { $in: rows.map((r) => r._id) }, date: { $gte: start } }).select('date minutesSpent').lean()
    : [];
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const days = Math.max(1, Math.round((end.getTime() - start.getTime()) / DAY));
  const loggedAfter = (dayEnd: number) => logs.reduce((s, l) => s + (new Date(l.date).getTime() >= dayEnd ? l.minutesSpent : 0), 0);
  const startRemaining = totals.remainingMinutes + loggedAfter(start.getTime());
  const round1 = (n: number) => Math.round(n * 10) / 10;
  const points: HoursBurndownPoint[] = [];
  for (let d = 0; d <= days; d++) {
    const day = new Date(start.getTime() + d * DAY);
    const ideal = (startRemaining * (days - d)) / days / 60;
    const actual = day.getTime() > today.getTime() ? null : (totals.remainingMinutes + loggedAfter(day.getTime() + DAY)) / 60;
    points.push({ date: day.toISOString().slice(0, 10), ideal: round1(ideal), actual: actual == null ? null : round1(actual) });
  }
  return { points, originalHours: round1(totals.originalMinutes / 60), loggedHours: round1(totals.loggedMinutes / 60), remainingHours: round1(totals.remainingMinutes / 60), unestimated: totals.unestimated };
}

export interface SprintSummary {
  totalIssues: number;
  completedIssues: number;
  remainingIssues: number;
  storyPointsCommitted: number;
  storyPointsCompleted: number;
  storyPointsRemaining: number;
}

export async function getSprintSummary(sprintId: string, projectId: string, userId: string): Promise<SprintSummary> {
  const userObjectId = new mongoose.Types.ObjectId(userId);
  const member = await ProjectMember.findOne({ project: projectId, user: userObjectId });
  if (!member) throw new ApiError(403, 'Access denied');

  const sprint = await Sprint.findById(sprintId).lean();
  if (!sprint) throw new ApiError(404, 'Sprint not found');
  if (String(sprint.project) !== String(projectId)) throw new ApiError(404, 'Sprint not found');

  const closedStatuses = await getClosedStatusNamesForProject(projectId);
  const isDone = (status: string): boolean => closedStatuses.includes(status);

  const issues = await Issue.find({ sprint: sprintId, project: projectId })
    .select('storyPoints status')
    .lean();

  const totalIssues = issues.length;
  const completedIssues = issues.filter((i) => isDone(i.status)).length;
  const remainingIssues = totalIssues - completedIssues;
  const storyPointsCommitted = issues.reduce((s, i) => s + (i.storyPoints ?? 0), 0);
  const storyPointsCompleted = issues
    .filter((i) => isDone(i.status))
    .reduce((s, i) => s + (i.storyPoints ?? 0), 0);
  const storyPointsRemaining = storyPointsCommitted - storyPointsCompleted;

  return {
    totalIssues,
    completedIssues,
    remainingIssues,
    storyPointsCommitted,
    storyPointsCompleted,
    storyPointsRemaining,
  };
}
