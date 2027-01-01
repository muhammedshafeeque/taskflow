import { ApiError } from '../../utils/ApiError';
import { authorMatch, narrowAudience, timesheetAudience } from './timesheetAudience';
import mongoose from 'mongoose';
import { WorkLog, type IWorkLog } from './workLog.model';
import { getProjectObjectIdsInWorkspace } from '../projects/workspaceProjectAccess';
import { Issue } from '../issues/issue.model';
import { notifyProjectRefresh } from '../../websocket';
import { applyRemainingAdjust, remainingBefore, type RemainingAdjust } from '../issues/issueTime.service';
import { formatMinutes } from '../../shared/workDuration';

export interface PaginationOptions {
  page?: number;
  limit?: number;
}

export interface PaginatedResult<T> {
  data: T[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export async function create(
  issueId: string,
  authorId: string,
  minutesSpent: number,
  date: Date,
  description?: string,
  options?: {
    laneId?: string;
    overrunReason?: string;
    billable?: boolean;
    memberPermissions?: string[];
    userGlobalPermissions?: string[];
    activeOrganizationId?: string;
    draftKey?: string;
    /** How the issue's remaining time changes (AUT-127); default takes the time off. */
    remaining?: RemainingAdjust;
  }
): Promise<unknown> {
  const issue = await Issue.findById(issueId).select('-description').lean();
  if (!issue?.project) {
    const { ApiError } = await import('../../utils/ApiError');
    throw new ApiError(404, 'Issue not found');
  }
  const projectId = String(issue.project);
  const { assertWeekOpen } = await import('./timesheetApproval');
  await assertWeekOpen(authorId, date);

  const { evaluateForIssueAction } = await import('../projectRules/projectRules.service');
  const { getIssueRulePayload, getLoggedMinutesForLane } = await import('../stageEstimates/stageEstimate.service');
  const { Project } = await import('../projects/project.model');
  const project = await Project.findById(projectId).lean();

  const laneId = options?.laneId;
  let exceedsApproved = false;
  if (laneId && project) {
    const payload = await getIssueRulePayload(issueId, project as Record<string, unknown>, laneId);
    const approvedMinutes = (payload.approvedMinutes as number) ?? 0;
    const logged = await getLoggedMinutesForLane(issueId, laneId);
    exceedsApproved = approvedMinutes > 0 && logged + minutesSpent > approvedMinutes;
  }

  const { getProjectPermissionsForUser } = await import('../../middleware/requireProjectPermission');
  const perms =
    options?.memberPermissions ??
    (await getProjectPermissionsForUser(
      projectId,
      authorId,
      options?.userGlobalPermissions,
      options?.activeOrganizationId
    ));

  const rulePayload = {
    ...(await getIssueRulePayload(issueId, (project ?? {}) as Record<string, unknown>, laneId)),
    exceedsApproved,
    overrunReason: options?.overrunReason,
  };

  const result = await evaluateForIssueAction(projectId, {
    issue: issue as Record<string, unknown>,
    action: 'worklog.create',
    userId: authorId,
    memberPermissions: perms,
    payload: rulePayload,
  });
  if (!result.allowed) {
    const { ApiError } = await import('../../utils/ApiError');
    throw new ApiError(403, result.violations[0]?.message ?? 'Work log blocked by project rules', {
      ruleViolations: result.violations,
    });
  }

  const before = await remainingBefore(issueId);
  const doc = await WorkLog.create({
    issue: issueId,
    author: authorId,
    minutesSpent,
    date,
    description,
    laneId,
    overrunReason: options?.overrunReason,
    billable: options?.billable ?? true,
    draftKey: options?.draftKey,
  });
  await applyRemainingAdjust(issueId, minutesSpent, options?.remaining, before);
  const populated = await WorkLog.findById(doc._id)
    .populate('author', 'name email')
    .lean();
  if (issue?.project) notifyProjectRefresh(String(issue.project));

  if (exceedsApproved && options?.overrunReason) {
    const issueHistoryService = await import('../issues/issueHistory.service');
    await issueHistoryService.recordFieldChanges(issueId, authorId, [
      {
        field: 'worklogOverrun',
        fromValue: laneId,
        toValue: options.overrunReason,
      },
    ]);
  }

  return populated ?? doc.toObject();
}

export async function findByIssue(
  issueId: string,
  pagination: PaginationOptions = { page: 1, limit: 20 }
): Promise<PaginatedResult<unknown>> {
  const page = pagination.page ?? 1;
  const limit = pagination.limit ?? 20;
  const skip = (page - 1) * limit;

  const [data, total] = await Promise.all([
    WorkLog.find({ issue: issueId })
      .populate('author', 'name email')
      .sort({ date: -1, createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    WorkLog.countDocuments({ issue: issueId }),
  ]);

  return {
    data,
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit) || 1,
  };
}

export async function update(
  workLogId: string,
  issueId: string,
  authorId: string,
  update: Partial<Pick<IWorkLog, 'minutesSpent' | 'date' | 'description' | 'billable'>>,
  remaining?: RemainingAdjust
): Promise<unknown | null> {
  const locked = await WorkLog.exists({ _id: workLogId, approvalStatus: { $in: ['submitted', 'approved'] } });
  if (locked) throw new ApiError(409, 'This time is in a submitted or approved timesheet');
  if (update.date != null) {
    // Moving time to another day must not put it into a submitted or approved week (AUT-237).
    const { assertWeekOpen } = await import('./timesheetApproval');
    await assertWeekOpen(authorId, new Date(update.date));
  }
  const previous = await WorkLog.findOne({ _id: workLogId, issue: issueId, author: authorId }).select('minutesSpent').lean();
  const before = previous ? await remainingBefore(issueId) : null;
  const workLog = await WorkLog.findOneAndUpdate(
    { _id: workLogId, issue: issueId, author: authorId },
    { $set: update },
    { new: true, runValidators: true }
  )
    .populate('author', 'name email')
    .lean();

  if (workLog) {
    // Remaining time follows a change to the time spent (AUT-127).
    const delta = (update.minutesSpent ?? previous!.minutesSpent) - previous!.minutesSpent;
    if (delta !== 0 || remaining) await applyRemainingAdjust(issueId, delta, remaining, before!);
    const issue = await Issue.findById(issueId).select('project').lean();
    if (issue?.project) notifyProjectRefresh(String(issue.project));
  }
  return workLog ?? null;
}

export async function remove(
  workLogId: string,
  issueId: string,
  authorId: string
): Promise<boolean> {
  const before = await remainingBefore(issueId);
  const result = await WorkLog.findOneAndDelete({
    _id: workLogId,
    issue: issueId,
    author: authorId,
    approvalStatus: { $nin: ['submitted', 'approved'] },
  });
  if (result != null) {
    // Deleting logged time gives it back to a remaining time someone set (AUT-127).
    await applyRemainingAdjust(issueId, -result.minutesSpent, undefined, before);
    const issue = await Issue.findById(issueId).select('project').lean();
    if (issue?.project) notifyProjectRefresh(String(issue.project));
  }
  return result != null;
}

export interface TimesheetUserRow {
  userId: string;
  userName: string;
  byDate: Record<string, number>;
  total: number;
}

export interface TimesheetResult {
  byUser: TimesheetUserRow[];
  byDate: Record<string, number>;
  dateRange: { start: string; end: string };
}

export async function getProjectTimesheet(
  projectId: string,
  start: Date,
  end: Date
): Promise<TimesheetResult> {
  const startDay = new Date(start);
  startDay.setHours(0, 0, 0, 0);
  const endDay = new Date(end);
  endDay.setHours(23, 59, 59, 999);

  const projectObjectId = new mongoose.Types.ObjectId(projectId);

  const logs = await WorkLog.aggregate([
    {
      $match: {
        date: { $gte: startDay, $lte: endDay },
      },
    },
    {
      $lookup: {
        from: 'issues',
        localField: 'issue',
        foreignField: '_id',
        as: 'issue',
      },
    },
    { $unwind: '$issue' },
    {
      $match: {
        'issue.project': projectObjectId,
      },
    },
    {
      $lookup: {
        from: 'users',
        localField: 'author',
        foreignField: '_id',
        as: 'authorDoc',
      },
    },
    { $unwind: '$authorDoc' },
    {
      $project: {
        minutesSpent: 1,
        author: '$author',
        authorName: '$authorDoc.name',
        dateStr: {
          $dateToString: { format: '%Y-%m-%d', date: '$date' },
        },
      },
    },
  ]);

  const byUserMap = new Map<string, TimesheetUserRow>();
  const byDate: Record<string, number> = {};

  for (const log of logs as {
    minutesSpent: number;
    author: mongoose.Types.ObjectId;
    authorName: string;
    dateStr: string;
  }[]) {
    const userId = String(log.author);
    let row = byUserMap.get(userId);
    if (!row) {
      row = {
        userId,
        userName: log.authorName,
        byDate: {},
        total: 0,
      };
      byUserMap.set(userId, row);
    }
    row.byDate[log.dateStr] = (row.byDate[log.dateStr] ?? 0) + log.minutesSpent;
    row.total += log.minutesSpent;
    byDate[log.dateStr] = (byDate[log.dateStr] ?? 0) + log.minutesSpent;
  }

  return {
    byUser: Array.from(byUserMap.values()),
    byDate,
    dateRange: {
      start: startDay.toISOString(),
      end: endDay.toISOString(),
    },
  };
}

/**
 * Global timesheet: work logs across the workspace's projects, for the people the viewer may see (AUT-375): their
 * own, or everyone in their timesheet scope, narrowed to one person or team when they pick one.
 */
export async function getGlobalTimesheet(
  viewer: { id: string; role?: string; permissions?: string[] },
  start: Date,
  end: Date,
  taskflowOrganizationId?: string | null,
  pick: { userId?: string; teamId?: string } = {}
): Promise<TimesheetResult & { scope: 'self' | 'team' | 'all' }> {
  const startDay = new Date(start);
  startDay.setHours(0, 0, 0, 0);
  const endDay = new Date(end);
  endDay.setHours(23, 59, 59, 999);

  const audience = await timesheetAudience(viewer, taskflowOrganizationId, 'read');
  const people = await narrowAudience(audience, taskflowOrganizationId, pick);
  const projectIds = audience.projectIds;
  if (projectIds.length === 0) {
    return {
      byUser: [],
      byDate: {},
      dateRange: { start: startDay.toISOString(), end: endDay.toISOString() },
      scope: audience.scope,
    };
  }

  const logs = await WorkLog.aggregate([
    {
      $match: {
        date: { $gte: startDay, $lte: endDay },
        ...authorMatch(people),
      },
    },
    {
      $lookup: {
        from: 'issues',
        localField: 'issue',
        foreignField: '_id',
        as: 'issue',
      },
    },
    { $unwind: '$issue' },
    { $match: { 'issue.project': { $in: projectIds } } },
    {
      $lookup: {
        from: 'users',
        localField: 'author',
        foreignField: '_id',
        as: 'authorDoc',
      },
    },
    { $unwind: '$authorDoc' },
    {
      $project: {
        minutesSpent: 1,
        author: '$author',
        authorName: '$authorDoc.name',
        dateStr: { $dateToString: { format: '%Y-%m-%d', date: '$date' } },
      },
    },
  ]);

  const byUserMap = new Map<string, TimesheetUserRow>();
  const byDate: Record<string, number> = {};

  for (const log of logs as {
    minutesSpent: number;
    author: mongoose.Types.ObjectId;
    authorName: string;
    dateStr: string;
  }[]) {
    const uid = String(log.author);
    let row = byUserMap.get(uid);
    if (!row) {
      row = { userId: uid, userName: log.authorName, byDate: {}, total: 0 };
      byUserMap.set(uid, row);
    }
    row.byDate[log.dateStr] = (row.byDate[log.dateStr] ?? 0) + log.minutesSpent;
    row.total += log.minutesSpent;
    byDate[log.dateStr] = (byDate[log.dateStr] ?? 0) + log.minutesSpent;
  }

  return {
    byUser: Array.from(byUserMap.values()).sort((x, y) => x.userName.localeCompare(y.userName)),
    byDate,
    dateRange: { start: startDay.toISOString(), end: endDay.toISOString() },
    scope: audience.scope,
  };
}

export interface TimesheetDetailItem {
  _id: string;
  issueId: string;
  issueKey: string;
  issueTitle: string;
  projectName: string;
  projectId: string;
  minutesSpent: number;
  date: string;
  description?: string;
  billable?: boolean;
  approvalStatus?: string;
  authorId: string;
  authorName: string;
  createdAt: string;
}

/** Work logs for a specific user and date, scoped to projects the requesting user can access. */
export async function getTimesheetDetails(
  viewer: { id: string; role?: string; permissions?: string[] },
  targetUserId: string,
  dateStr: string,
  taskflowOrganizationId?: string | null
): Promise<TimesheetDetailItem[]> {
  // Someone else's day needs the same read permission and scope as the timesheet (AUT-375).
  const audience = await timesheetAudience(viewer, taskflowOrganizationId, 'read');
  if (!mongoose.isValidObjectId(targetUserId) || (audience.userIds && !audience.userIds.has(String(targetUserId)))) throw new ApiError(404, 'Person not found');
  const projectIds = audience.projectIds;
  if (projectIds.length === 0) return [];

  const targetDate = new Date(dateStr);
  targetDate.setHours(0, 0, 0, 0);
  const targetDateEnd = new Date(targetDate);
  targetDateEnd.setHours(23, 59, 59, 999);

  const targetUserObjectId = new mongoose.Types.ObjectId(targetUserId);

  const logs = await WorkLog.aggregate([
    {
      $match: {
        author: targetUserObjectId,
        date: { $gte: targetDate, $lte: targetDateEnd },
      },
    },
    {
      $lookup: {
        from: 'issues',
        localField: 'issue',
        foreignField: '_id',
        as: 'issue',
      },
    },
    { $unwind: '$issue' },
    { $match: { 'issue.project': { $in: projectIds } } },
    {
      $lookup: {
        from: 'projects',
        localField: 'issue.project',
        foreignField: '_id',
        as: 'project',
      },
    },
    { $unwind: '$project' },
    {
      $lookup: {
        from: 'users',
        localField: 'author',
        foreignField: '_id',
        as: 'authorDoc',
      },
    },
    { $unwind: '$authorDoc' },
    {
      $project: {
        _id: 1,
        issueId: '$issue._id',
        issueKey: '$issue.key',
        issueTitle: '$issue.title',
        projectName: '$project.name',
        projectId: '$project._id',
        minutesSpent: 1,
        date: 1,
        description: 1,
        billable: 1,
        approvalStatus: 1,
        authorId: '$author',
        authorName: '$authorDoc.name',
        createdAt: 1,
      },
    },
    { $sort: { createdAt: -1 } },
  ]);

  return (logs as {
    _id: mongoose.Types.ObjectId;
    issueId: mongoose.Types.ObjectId;
    issueKey?: string;
    issueTitle?: string;
    projectName?: string;
    projectId?: mongoose.Types.ObjectId;
    minutesSpent: number;
    date: Date;
    description?: string;
    billable?: boolean;
    approvalStatus?: string;
    authorId: mongoose.Types.ObjectId;
    authorName: string;
    createdAt: Date;
  }[]).map((l) => ({
    billable: l.billable !== false,
    approvalStatus: l.approvalStatus ?? 'draft',
    _id: String(l._id),
    issueId: String(l.issueId),
    issueKey: l.issueKey ?? String(l.issueId).slice(-6),
    issueTitle: l.issueTitle ?? '',
    projectName: l.projectName ?? '',
    projectId: String(l.projectId ?? ''),
    minutesSpent: l.minutesSpent,
    date: l.date instanceof Date ? l.date.toISOString().slice(0, 10) : String(l.date).slice(0, 10),
    description: l.description,
    authorId: String(l.authorId),
    authorName: l.authorName,
    createdAt: l.createdAt instanceof Date ? l.createdAt.toISOString() : String(l.createdAt),
  }));
}

/** "1d 2h 30m", with days of the workspace's working-day length (AUT-244). */
function formatMinutesForExport(minutes: number, hoursPerDay?: number): string {
  return formatMinutes(minutes, hoursPerDay);
}

/** All work log details for date range, for Excel export. */
export async function getTimesheetExportData(
  viewer: { id: string; role?: string; permissions?: string[] },
  start: Date,
  end: Date,
  taskflowOrganizationId?: string | null,
  pick: { userId?: string; teamId?: string } = {}
): Promise<TimesheetDetailItem[]> {
  // The same people as the page, with the export permission (AUT-375).
  const audience = await timesheetAudience(viewer, taskflowOrganizationId, 'export');
  const people = await narrowAudience(audience, taskflowOrganizationId, pick);
  const projectIds = audience.projectIds;
  if (projectIds.length === 0) return [];

  const startDay = new Date(start);
  startDay.setHours(0, 0, 0, 0);
  const endDay = new Date(end);
  endDay.setHours(23, 59, 59, 999);

  const logs = await WorkLog.aggregate([
    {
      $match: {
        date: { $gte: startDay, $lte: endDay },
        ...authorMatch(people),
      },
    },
    {
      $lookup: {
        from: 'issues',
        localField: 'issue',
        foreignField: '_id',
        as: 'issue',
      },
    },
    { $unwind: '$issue' },
    { $match: { 'issue.project': { $in: projectIds } } },
    {
      $lookup: {
        from: 'projects',
        localField: 'issue.project',
        foreignField: '_id',
        as: 'project',
      },
    },
    { $unwind: '$project' },
    {
      $lookup: {
        from: 'users',
        localField: 'author',
        foreignField: '_id',
        as: 'authorDoc',
      },
    },
    { $unwind: '$authorDoc' },
    {
      $project: {
        _id: 1,
        issueId: '$issue._id',
        issueKey: '$issue.key',
        issueTitle: '$issue.title',
        projectName: '$project.name',
        projectId: '$project._id',
        minutesSpent: 1,
        date: 1,
        description: 1,
        authorId: '$author',
        authorName: '$authorDoc.name',
        createdAt: 1,
      },
    },
    { $sort: { date: 1, authorName: 1, createdAt: 1 } },
  ]);

  return (logs as {
    _id: mongoose.Types.ObjectId;
    issueId: mongoose.Types.ObjectId;
    issueKey?: string;
    issueTitle?: string;
    projectName?: string;
    projectId?: mongoose.Types.ObjectId;
    minutesSpent: number;
    date: Date;
    description?: string;
    authorId: mongoose.Types.ObjectId;
    authorName: string;
    createdAt: Date;
  }[]).map((l) => ({
    _id: String(l._id),
    issueId: String(l.issueId),
    issueKey: l.issueKey ?? String(l.issueId).slice(-6),
    issueTitle: l.issueTitle ?? '',
    projectName: l.projectName ?? '',
    projectId: String(l.projectId ?? ''),
    minutesSpent: l.minutesSpent,
    date: l.date instanceof Date ? l.date.toISOString().slice(0, 10) : String(l.date).slice(0, 10),
    description: l.description,
    authorId: String(l.authorId),
    authorName: l.authorName,
    createdAt: l.createdAt instanceof Date ? l.createdAt.toISOString() : String(l.createdAt),
  }));
}

export { formatMinutesForExport };

