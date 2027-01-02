import { notifyIssuePeople } from '../notifications/domainNotify';
import { checkWipOnMove, type WipWarning } from '../boards/boardWip.service';
import { createWithNextKey } from './issueKey';
import mongoose from 'mongoose';
import { Issue } from './issue.model';
import { Project } from '../projects/project.model';
import { defaultStatusName } from '../../shared/projectStatuses';
import { issueTextSearchClause } from './issueTextSearch';
import { ProjectMember } from '../projects/projectMember.model';
import { ApiError } from '../../utils/ApiError';
import * as issueHistoryService from './issueHistory.service';
import type { CreateIssueBody, UpdateIssueBody, ListIssuesQuery } from './issue.validation';
import type { PaginationOptions, PaginatedResult } from '../projects/projects.service';
import { parseJql } from './jqlParser';
import { notifyProjectRefresh } from '../../websocket';
import { planDelete, trashIssues, type SubtaskChoice } from './trash/issueTrash.service';
import { RANK_SORT, reorderWithinSlots } from './issueRank';
import { getProjectPermissionsForUser } from '../../middleware/requireProjectPermission';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';
import { PROJECT_PERMISSIONS } from '../../shared/constants/permissions';
import * as watchersService from '../watchers/watchers.service';
import { getClosedStatusNamesForProject, getClosedStatusNamesFromStatuses } from '../projects/statusClassification';
import * as issueNotification from './issueNotification.service';
import { emitIssueEvent } from '../webhooks/workspaceEvents';
import {
  normalizeFixVersionsInput,
  withNormalizedFixVersion,
} from './issueVersionFields';
import type { IProjectCustomField } from '../projects/project.model';
import { LEGACY_CLOSED_STATUS_NAMES } from '../../shared/projectStatuses';

const DEFAULT_STATUS = 'Backlog';

async function stripFormulaKeysFromCustomFieldValues(
  projectId: string,
  values: Record<string, unknown> | undefined
): Promise<Record<string, unknown>> {
  if (!values || Object.keys(values).length === 0) return values ?? {};
  const project = await Project.findById(projectId).select('customFields').lean();
  const formulaKeys = new Set(
    ((project as { customFields?: IProjectCustomField[] } | null)?.customFields ?? [])
      .filter((f) => f.fieldType === 'formula')
      .map((f) => f.key)
  );
  if (formulaKeys.size === 0) return values;
  const out = { ...values };
  for (const k of formulaKeys) delete out[k];
  return out;
}

async function enrichIssueRecord(issue: Record<string, unknown>): Promise<Record<string, unknown> & { key: string }> {
  const projectRef = issue.project as { _id?: unknown } | string | undefined;
  const projectId = projectRef
    ? typeof projectRef === 'object' && projectRef && '_id' in projectRef
      ? String(projectRef._id)
      : String(projectRef)
    : '';
  if (!projectId) return mapIssue(issue);
  const project = await Project.findById(projectId).select('customFields').lean();
  const fields = (project as { customFields?: IProjectCustomField[] } | null)?.customFields ?? [];
  if (!fields.some((f) => f.fieldType === 'formula')) return mapIssue(issue);
  const { enrichCalculatedCustomFields } = await import('../projects/customFieldFormula.service');
  const enriched = enrichCalculatedCustomFields(fields, issue);
  return mapIssue({ ...issue, customFieldValues: enriched });
}

async function validateParent(
  parentId: string | null | undefined,
  projectId: string,
  childId?: string
): Promise<void> {
  if (!parentId) return;
  const parent = await Issue.findById(parentId).select('project type').lean();
  if (!parent) throw new ApiError(404, 'Parent issue not found');
  if (String(parent.project) !== String(projectId)) {
    throw new ApiError(400, 'Parent must be in the same project');
  }
  if (childId && String(parentId) === String(childId)) {
    throw new ApiError(400, 'Issue cannot be its own parent');
  }
  // Prevent circular: parent cannot be a descendant of child
  if (childId) {
    let current = await Issue.findById(parentId).select('parent').lean();
    while (current) {
      if (String(current._id) === String(childId)) {
        throw new ApiError(400, 'Circular parent reference');
      }
      if (!current.parent) break;
      current = await Issue.findById(current.parent).select('parent').lean();
    }
  }
}

export async function create(
  input: CreateIssueBody,
  reporterId: string,
  syncOptions?: { syncOrigin?: 'ado' | 'taskflow' }
): Promise<unknown> {
  const projectId = input.project;
  await validateParent(input.parent ?? undefined, projectId);

  const project = await Project.findById(projectId).select('statuses defaultStatusId').lean();
  if (!project) throw new ApiError(404, 'Project not found');
  const effectiveReporter = input.reporter ?? reporterId;
  // Without a status, an issue starts in the project's default status (AUT-72).
  const status = input.status ?? defaultStatusName(project, DEFAULT_STATUS);
  const customFieldValues = await stripFormulaKeysFromCustomFieldValues(projectId, (input.customFieldValues ?? {}) as Record<string, unknown>);

  // The key is "<project key>-<next number>", unique within the project; a taken number moves on (AUT-66).
  let issueKey = '';
  const doc = await createWithNextKey(projectId, (key) => {
    issueKey = key;
    return Issue.create({
    title: input.title,
    description: input.description ?? '',
    type: input.type ?? 'Task',
    priority: input.priority ?? 'Medium',
    status: status,
    assignee: input.assignee ?? undefined,
    reporter: effectiveReporter,
    project: projectId,
    key: issueKey,
    sprint:
      input.sprint !== undefined && input.sprint !== null && input.sprint !== ''
        ? input.sprint
        : undefined,
    boardColumn: input.boardColumn ?? status,
    labels: input.labels ?? [],
    dueDate: input.dueDate ? new Date(input.dueDate) : undefined,
    startDate: input.startDate ? new Date(input.startDate) : undefined,
    storyPoints: input.storyPoints ?? undefined,
    timeEstimateMinutes: input.timeEstimateMinutes,
    checklist: input.checklist ?? [],
    customFieldValues,
    fixVersion: (() => {
      const ids = normalizeFixVersionsInput(input.fixVersion);
      return ids?.length ? ids : undefined;
    })(),
    affectsVersions: input.affectsVersions ?? undefined,
    parent: input.parent ?? undefined,
    milestone: input.milestone ?? undefined,
    });
  });
  await issueHistoryService.recordCreated(String(doc._id), effectiveReporter);
  if (projectId) notifyProjectRefresh(String(projectId));

  if (syncOptions?.syncOrigin !== 'ado' && input.assignee) {
    const assigneeId = String(input.assignee);
    if (assigneeId !== effectiveReporter) {
      issueNotification
        .notifyIssueAssigned({
          issue: {
            _id: String(doc._id),
            key: issueKey,
            title: input.title,
            type: input.type ?? 'Task',
            status: status,
            project: projectId,
          },
          assigneeUserId: assigneeId,
          actorUserId: effectiveReporter,
        })
        .catch((err) => console.error('[issue] assign notify on create failed:', err));
    }
  }

  if (syncOptions?.syncOrigin !== 'ado') {
    import('../integrations/ado/adoSync.service')
      .then((m) => m.syncIssueToAdo(String(doc._id), { syncOrigin: 'taskflow' }))
      .catch((err) => console.error('[ado] outbound sync on create failed:', err));
  }

  emitIssueEvent(String(projectId), 'issue.created', {
    issueId: String(doc._id),
    key: issueKey,
    title: input.title,
    type: input.type ?? 'Task',
    status: status,
    priority: input.priority,
  });
  import('../projectRules/projectRules.automation')
    .then((m) => m.runIssueAutomations({ trigger: 'issue.created', issueId: String(doc._id), actorId: effectiveReporter }))
    .catch((err) => console.error('[automation] issue.created failed:', err));

  return enrichIssueRecord(withNormalizedFixVersion(doc.toObject() as unknown as Record<string, unknown>));
}

export interface ListIssuesFilters {
  project?: string | string[];
  status?: string | string[];
  statusExclude?: string | string[];
  assignee?: string | string[];
  reporter?: string | string[];
  sprint?: string | string[];
  milestone?: string | string[];
  type?: string | string[];
  priority?: string | string[];
  labels?: string | string[];
  storyPoints?: string | string[];
  hasStoryPoints?: boolean;
  hasEstimate?: boolean;
  fixVersion?: string | string[];
  affectsVersions?: string | string[];
  hasParent?: boolean;
  hasDueDate?: boolean;
  dueDatePreset?: 'overdue' | 'today' | 'this_week';
  hasStartDate?: boolean;
  unassigned?: boolean;
  /** Text found in the key (ticket number), title, description or comments (AUT-74). */
  q?: string;
  /** `rank`: the project's priority order (AUT-75). Default: newest first. */
  sort?: 'rank';
}

const SPRINT_BACKLOG_TOKENS = new Set(['', 'null', 'backlog', '__backlog__']);

function mergeAndClause(filter: Record<string, unknown>, clause: Record<string, unknown>): void {
  const existingAnd = filter.$and as Record<string, unknown>[] | undefined;
  if (existingAnd) {
    existingAnd.push(clause);
    return;
  }
  const snapshot = { ...filter };
  Object.keys(filter).forEach((k) => delete filter[k]);
  filter.$and = [snapshot, clause];
}

function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

/** Who is listing issues: their active workspace and whether they hold global project access. */
export interface IssueListScope {
  organizationId?: string;
  /** Global project admin (see hasProjectFullAccess): may name any project in the workspace. */
  fullProjectAccess?: boolean;
  /** The user's global permissions, to decide where they may search comments (AUT-74). */
  permissions?: string[];
  /** Leave archived projects out (AUT-122): for lists that offer projects to work in, like boards. */
  liveOnly?: boolean;
}

/**
 * Projects whose issues a user may list. By default their memberships, limited to the active workspace so a
 * user in several workspaces never gets another workspace's issues (whose ids the API would then refuse).
 * When `requested` names projects, only the ones the user may read are kept: their memberships, or any
 * project in the workspace for global project admins.
 */
export async function listableProjectIds(
  userId: string,
  scope: IssueListScope = {},
  requested: string[] = []
): Promise<mongoose.Types.ObjectId[]> {
  const orgFilter = scope.organizationId && mongoose.Types.ObjectId.isValid(scope.organizationId)
    ? { taskflowOrganizationId: new mongoose.Types.ObjectId(scope.organizationId) }
    : {};
  const wanted = requested.filter((id) => mongoose.Types.ObjectId.isValid(id)).map((id) => new mongoose.Types.ObjectId(id));
  if (requested.length && scope.fullProjectAccess) {
    return Project.find({ _id: { $in: wanted }, ...orgFilter }).distinct('_id') as Promise<mongoose.Types.ObjectId[]>;
  }
  const userObjectId = mongoose.Types.ObjectId.isValid(userId) ? new mongoose.Types.ObjectId(userId) : userId;
  const memberIds = await ProjectMember.find({ user: userObjectId }).distinct('project');
  if (!memberIds.length) return [];
  const candidates = requested.length ? wanted.filter((id) => memberIds.some((m) => String(m) === String(id))) : memberIds;
  if (!candidates.length) return [];
  if (!orgFilter.taskflowOrganizationId && !scope.liveOnly) return candidates as mongoose.Types.ObjectId[];
  return Project.find({ _id: { $in: candidates }, ...orgFilter, ...(scope.liveOnly ? { archived: { $ne: true } } : {}) }).distinct('_id') as Promise<mongoose.Types.ObjectId[]>;
}

function endOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999);
}

export async function findAll(
  filters: ListIssuesFilters = {},
  pagination: PaginationOptions = { page: 1, limit: 20 },
  userId?: string,
  scope: IssueListScope = {}
): Promise<PaginatedResult<unknown>> {
  const { page, limit } = pagination;
  const skip = (page - 1) * limit;

  const filter: Record<string, unknown> = {};
  const toArr = (v: string | string[] | undefined): string[] => {
    if (v === undefined || v === '') return [];
    if (Array.isArray(v)) return v.filter(Boolean);
    return v.split(',').map((s) => s.trim()).filter(Boolean);
  };
  let projectArr = toArr(filters.project);
  // Projects being listed, for the text search's comment lookup.
  let listedProjectIds: string[] = projectArr;
  if (userId) {
    // Named projects are narrowed to the ones this user may read; otherwise every project they are on here.
    const projectIds = await listableProjectIds(userId, scope, projectArr);
    if (projectIds.length === 0) {
      return { data: [], total: 0, page, limit, totalPages: 0 };
    }
    if (projectArr.length) projectArr = projectIds.map(String);
    listedProjectIds = projectIds.map(String);
    filter.project = projectIds.length === 1 ? projectIds[0] : { $in: projectIds };
  } else if (projectArr.length > 0) {
    filter.project = projectArr.length === 1 ? projectArr[0] : { $in: projectArr };
  }
  const statusArr = toArr(filters.status);
  let statusExcludeArr = toArr(filters.statusExclude);
  if (!statusArr.length && statusExcludeArr.length && projectArr.length > 0) {
    const projects = await Project.find({ _id: { $in: projectArr } }).select('statuses').lean();
    const fromDb = new Set<string>();
    for (const p of projects) {
      let names = getClosedStatusNamesFromStatuses((p as { statuses?: Array<{ name?: string; isClosed?: boolean }> }).statuses);
      if (names.length === 0) names = [...LEGACY_CLOSED_STATUS_NAMES];
      names.forEach((n) => fromDb.add(n));
    }
    statusExcludeArr = [...new Set([...statusExcludeArr, ...fromDb])];
  }
  if (statusArr.length) {
    filter.status = statusArr.length === 1 ? statusArr[0] : { $in: statusArr };
  } else if (statusExcludeArr.length) {
    const lowered = [...new Set(statusExcludeArr.map((s) => s.trim().toLowerCase()).filter(Boolean))];
    filter.$expr = {
      $not: {
        $in: [{ $toLower: { $ifNull: ['$status', ''] } }, lowered],
      },
    };
  }
  const assigneeArr = toArr(filters.assignee).filter((id) => id !== '__unassigned__');
  const wantsUnassigned = filters.unassigned === true || toArr(filters.assignee).includes('__unassigned__');
  if (assigneeArr.length > 0 && wantsUnassigned) {
    mergeAndClause(filter, {
      $or: [
        { assignee: assigneeArr.length === 1 ? assigneeArr[0] : { $in: assigneeArr } },
        { assignee: null },
        { assignee: { $exists: false } },
      ],
    });
  } else if (wantsUnassigned) {
    mergeAndClause(filter, { $or: [{ assignee: null }, { assignee: { $exists: false } }] });
  } else if (assigneeArr.length) {
    filter.assignee = assigneeArr.length === 1 ? assigneeArr[0] : { $in: assigneeArr };
  }
  const sprintArr = toArr(filters.sprint);
  if (sprintArr.length > 0) {
    const sprintIds = sprintArr.filter((s) => !SPRINT_BACKLOG_TOKENS.has(s));
    const includeBacklog = sprintArr.some((s) => SPRINT_BACKLOG_TOKENS.has(s));
    if (sprintIds.length > 0 && includeBacklog) {
      mergeAndClause(filter, {
        $or: [
          { sprint: sprintIds.length === 1 ? sprintIds[0] : { $in: sprintIds } },
          { sprint: null },
          { sprint: { $exists: false } },
        ],
      });
    } else if (includeBacklog) {
      mergeAndClause(filter, { $or: [{ sprint: null }, { sprint: { $exists: false } }] });
    } else if (sprintIds.length === 1) {
      filter.sprint = sprintIds[0];
    } else if (sprintIds.length > 1) {
      filter.sprint = { $in: sprintIds };
    }
  }
  const milestoneArr = toArr(filters.milestone);
  if (milestoneArr.length) {
    filter.milestone = milestoneArr.length === 1 ? milestoneArr[0] : { $in: milestoneArr };
  }
  const typeArr = toArr(filters.type);
  if (typeArr.length) filter.type = typeArr.length === 1 ? typeArr[0] : { $in: typeArr };
  const priorityArr = toArr(filters.priority);
  if (priorityArr.length) filter.priority = priorityArr.length === 1 ? priorityArr[0] : { $in: priorityArr };
  const reporterArr = toArr(filters.reporter);
  if (reporterArr.length) filter.reporter = reporterArr.length === 1 ? reporterArr[0] : { $in: reporterArr };
  const labelsArr = toArr(filters.labels);
  if (labelsArr.length) filter.labels = { $in: labelsArr };
  const storyPointsArr = toArr(filters.storyPoints).map((s) => parseInt(s, 10)).filter((n) => !Number.isNaN(n));
  if (storyPointsArr.length) filter.storyPoints = storyPointsArr.length === 1 ? storyPointsArr[0] : { $in: storyPointsArr };
  if (filters.hasStoryPoints === false) {
    const noStoryPoints = { $or: [{ storyPoints: null }, { storyPoints: { $exists: false } }] };
    const rest = { ...filter };
    Object.keys(filter).forEach((k) => delete (filter as Record<string, unknown>)[k]);
    (filter as Record<string, unknown>).$and = [rest, noStoryPoints];
  }
  if (filters.hasEstimate === false) {
    const noEstimate = {
      $or: [
        { timeEstimateMinutes: { $exists: false } },
        { timeEstimateMinutes: null },
        { timeEstimateMinutes: { $lte: 0 } },
      ],
    };
    const current = { ...filter };
    const existingAnd = (filter as Record<string, unknown>).$and as unknown[] | undefined;
    const andClauses = existingAnd ? [...existingAnd] : [current];
    andClauses.push(noEstimate);
    Object.keys(filter).forEach((k) => delete (filter as Record<string, unknown>)[k]);
    (filter as Record<string, unknown>).$and = andClauses;
  }
  if (filters.hasEstimate === true) {
    const hasEstimate = {
      timeEstimateMinutes: { $exists: true, $ne: null, $gt: 0 },
    };
    const current = { ...filter };
    const existingAnd = (filter as Record<string, unknown>).$and as unknown[] | undefined;
    const andClauses = existingAnd ? [...existingAnd] : [current];
    andClauses.push(hasEstimate);
    Object.keys(filter).forEach((k) => delete (filter as Record<string, unknown>)[k]);
    (filter as Record<string, unknown>).$and = andClauses;
  }
  const fixVersionArr = toArr(filters.fixVersion);
  if (fixVersionArr.length) {
    filter.fixVersion = fixVersionArr.length === 1 ? fixVersionArr[0] : { $in: fixVersionArr };
  }
  const affectsArr = toArr(filters.affectsVersions);
  if (affectsArr.length) filter.affectsVersions = { $in: affectsArr };
  if (filters.hasParent === true) filter.parent = { $exists: true, $ne: null };
  if (filters.hasParent === false) {
    mergeAndClause(filter, { $or: [{ parent: null }, { parent: { $exists: false } }] });
  }
  if (filters.hasDueDate === false) {
    mergeAndClause(filter, { $or: [{ dueDate: null }, { dueDate: { $exists: false } }] });
  }
  if (filters.hasDueDate === true) {
    mergeAndClause(filter, { dueDate: { $exists: true, $ne: null } });
  }
  if (filters.dueDatePreset === 'overdue') {
    mergeAndClause(filter, { dueDate: { $lt: startOfDay(new Date()), $ne: null } });
  } else if (filters.dueDatePreset === 'today') {
    const start = startOfDay(new Date());
    mergeAndClause(filter, { dueDate: { $gte: start, $lte: endOfDay(new Date()) } });
  } else if (filters.dueDatePreset === 'this_week') {
    const now = new Date();
    const day = now.getDay();
    const monday = new Date(now);
    monday.setDate(now.getDate() - ((day + 6) % 7));
    const sunday = new Date(monday);
    sunday.setDate(monday.getDate() + 6);
    mergeAndClause(filter, { dueDate: { $gte: startOfDay(monday), $lte: endOfDay(sunday) } });
  }
  if (filters.hasStartDate === false) {
    mergeAndClause(filter, { $or: [{ startDate: null }, { startDate: { $exists: false } }] });
  }
  if (filters.hasStartDate === true) {
    mergeAndClause(filter, { startDate: { $exists: true, $ne: null } });
  }

  const textClause = await issueTextSearchClause(
    filters.q,
    listedProjectIds,
    userId ? { userId, permissions: scope.permissions, organizationId: scope.organizationId } : undefined
  );
  if (textClause) mergeAndClause(filter, textClause);

  const isBacklog =
    sprintArr.some((s) => SPRINT_BACKLOG_TOKENS.has(s)) &&
    sprintArr.filter((s) => !SPRINT_BACKLOG_TOKENS.has(s)).length === 0;
  // Rank order (AUT-75) for the backlog, or when asked for (sort=rank: list, boards); otherwise newest first.
  const sort: Record<string, 1 | -1> = isBacklog || filters.sort === 'rank' ? { ...RANK_SORT } : {};
  const [data, total] = await Promise.all([
    Issue.find(filter)
      .populate('reporter', 'name email')
      .populate('assignee', 'name email')
      .populate('project', 'name key')
      .populate('sprint', 'name status')
      .populate('parent', 'key title _id')
      .populate('milestone', 'name dueDate status')
      .sort(Object.keys(sort).length ? sort : { createdAt: -1 })
      .lean()
      .skip(skip)
      .limit(limit),
    Issue.countDocuments(filter),
  ]);

  return {
    data: (
      data as Array<{ _id: unknown; key?: string; project?: { key?: string } | unknown }>
    ).map((row) => mapIssue(row as Record<string, unknown>)),
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit) || 1,
  };
}

export function withIssueKey(
  issue: { _id: unknown; key?: string; project?: { key?: string } | unknown }
): typeof issue & { key: string } {
  const key =
    issue.key ||
    (issue.project && typeof issue.project === 'object' && issue.project && 'key' in issue.project
      ? `${(issue.project as { key: string }).key}-${String(issue._id).slice(-6)}`
      : String(issue._id).slice(-8));
  return { ...issue, key };
}

function mapIssue(issue: Record<string, unknown>): Record<string, unknown> & { key: string } {
  return withNormalizedFixVersion(
    withIssueKey(issue as { _id: unknown; key?: string; project?: { key?: string } | unknown })
  ) as Record<string, unknown> & { key: string };
}

export async function findById(id: string): Promise<unknown | null> {
  const issue = await Issue.findById(id)
    .populate('reporter', 'name email')
    .populate('assignee', 'name email')
    .populate('project', 'name key')
    .populate('sprint', 'name status')
    .populate('parent', 'key title _id')
    .populate('milestone', 'name dueDate status')
    .lean();
  return issue ? enrichIssueRecord(issue as Record<string, unknown>) : null;
}

export async function findChildren(parentId: string): Promise<unknown[]> {
  const children = await Issue.find({ parent: parentId })
    .populate('reporter', 'name email')
    .populate('assignee', 'name email')
    .populate('project', 'name key')
    .populate('sprint', 'name status')
    .sort({ key: 1 })
    .lean();
  return (children as Array<{ _id: unknown; key?: string; project?: { key?: string } | unknown }>).map(withIssueKey);
}

function toComparable(val: unknown): unknown {
  if (val === null || val === undefined) return val;
  if (val instanceof Date) return val.toISOString();
  if (val && typeof val === 'object' && '_id' in val) return String((val as { _id: unknown })._id);
  if (typeof val === 'object' && val !== null) return JSON.stringify(val);
  return val;
}

function arraysEqual(a: unknown[] | undefined, b: unknown[] | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((x, i) => toComparable(x) === toComparable(b[i]));
}

export async function update(
  id: string,
  input: UpdateIssueBody,
  authorId?: string,
  syncOptions?: { syncOrigin?: 'ado' | 'taskflow' }
): Promise<unknown | null> {
  const oldDoc = await Issue.findById(id).lean();
  if (!oldDoc) return null;

  const updateData: Record<string, unknown> = {};
  const unset: Record<string, 1> = {};
  if (input.title !== undefined) updateData.title = input.title;
  if (input.description !== undefined) updateData.description = input.description;
  if (input.type !== undefined) updateData.type = input.type;
  if (input.priority !== undefined) updateData.priority = input.priority;
  if (input.status !== undefined) updateData.status = input.status;
  if (input.assignee !== undefined && input.assignee !== '' && input.assignee !== null) {
    updateData.assignee = input.assignee;
  }
  if (input.reporter !== undefined && input.reporter !== '' && input.reporter !== null) {
    updateData.reporter = input.reporter;
  }
  if (input.sprint !== undefined && input.sprint !== '' && input.sprint !== null) {
    updateData.sprint = input.sprint;
  }
  if (input.boardColumn !== undefined) updateData.boardColumn = input.boardColumn;
  if (input.labels !== undefined) updateData.labels = input.labels;
  if (input.dueDate !== undefined) {
    if (input.dueDate) updateData.dueDate = new Date(input.dueDate);
  }
  if (input.startDate !== undefined) {
    if (input.startDate) updateData.startDate = new Date(input.startDate);
  }
  if (input.baselineDueDate !== undefined) {
    if (input.baselineDueDate) updateData.baselineDueDate = new Date(input.baselineDueDate);
  }
  if (input.baselineStartDate !== undefined) {
    if (input.baselineStartDate) updateData.baselineStartDate = new Date(input.baselineStartDate);
  }
  if (input.storyPoints !== undefined) {
    if (input.storyPoints === null) unset.storyPoints = 1;
    else updateData.storyPoints = input.storyPoints;
  }
  if (input.timeEstimateMinutes !== undefined) {
    if (input.timeEstimateMinutes === null) unset.timeEstimateMinutes = 1;
    else updateData.timeEstimateMinutes = input.timeEstimateMinutes;
  }
  if (input.remainingEstimateMinutes !== undefined) {
    if (input.remainingEstimateMinutes === null) unset.remainingEstimateMinutes = 1;
    else updateData.remainingEstimateMinutes = input.remainingEstimateMinutes;
  }
  if (input.checklist !== undefined) updateData.checklist = input.checklist;
  if (input.customFieldValues !== undefined) {
    updateData.customFieldValues = await stripFormulaKeysFromCustomFieldValues(
      String(oldDoc.project),
      input.customFieldValues as Record<string, unknown>
    );
  }

  if (input.assignee !== undefined && (input.assignee === '' || input.assignee === null)) unset.assignee = 1;
  if (input.sprint === null || input.sprint === '') unset.sprint = 1;
  if (input.dueDate === null || input.dueDate === '') unset.dueDate = 1;
  if (input.startDate === null || input.startDate === '') unset.startDate = 1;
  if (input.baselineDueDate === null || input.baselineDueDate === '') unset.baselineDueDate = 1;
  if (input.baselineStartDate === null || input.baselineStartDate === '') unset.baselineStartDate = 1;
  if (input.fixVersion !== undefined) {
    const fixVersions = normalizeFixVersionsInput(input.fixVersion);
    if (!fixVersions?.length) unset.fixVersion = 1;
    else updateData.fixVersion = fixVersions;
  }
  if (input.affectsVersions !== undefined) updateData.affectsVersions = input.affectsVersions;
  if (input.parent !== undefined) {
    await validateParent(input.parent, String(oldDoc.project), id);
    if (input.parent === null || input.parent === '') {
      unset.parent = 1;
    } else {
      updateData.parent = input.parent;
    }
  }
  if (input.milestone !== undefined) {
    if (input.milestone === null || input.milestone === '') {
      unset.milestone = 1;
    } else {
      updateData.milestone = input.milestone;
    }
  }

  const changes: Array<{ field: string; fromValue: unknown; toValue: unknown }> = [];
  const oldRaw = oldDoc as Record<string, unknown>;

  const addChange = (field: string, fromVal: unknown, toVal: unknown) => {
    if (toComparable(fromVal) !== toComparable(toVal)) {
      changes.push({ field, fromValue: fromVal, toValue: toVal });
    }
  };

  if (input.title !== undefined) addChange('title', oldRaw.title, input.title);
  if (input.description !== undefined) addChange('description', oldRaw.description, input.description);
  if (input.type !== undefined) addChange('type', oldRaw.type, input.type);
  if (input.priority !== undefined) addChange('priority', oldRaw.priority, input.priority);
  if (input.status !== undefined) addChange('status', oldRaw.status, input.status);
  if (input.assignee !== undefined) addChange('assignee', oldRaw.assignee, input.assignee || undefined);
  if (input.reporter !== undefined) addChange('reporter', oldRaw.reporter, input.reporter || undefined);
  if (input.sprint !== undefined) addChange('sprint', oldRaw.sprint, input.sprint ?? undefined);
  if (input.boardColumn !== undefined) addChange('boardColumn', oldRaw.boardColumn, input.boardColumn);
  if (input.labels !== undefined) addChange('labels', oldRaw.labels, input.labels);
  if (input.dueDate !== undefined) {
    const oldDate = oldRaw.dueDate ? (oldRaw.dueDate as Date).toISOString?.()?.slice(0, 10) : null;
    const newDate = input.dueDate ? new Date(input.dueDate).toISOString().slice(0, 10) : null;
    addChange('dueDate', oldDate, newDate);
  }
  if (input.startDate !== undefined) {
    const oldDate = oldRaw.startDate ? (oldRaw.startDate as Date).toISOString?.()?.slice(0, 10) : null;
    const newDate = input.startDate ? new Date(input.startDate).toISOString().slice(0, 10) : null;
    addChange('startDate', oldDate, newDate);
  }
  if (input.baselineDueDate !== undefined) {
    const oldDate = oldRaw.baselineDueDate ? (oldRaw.baselineDueDate as Date).toISOString?.()?.slice(0, 10) : null;
    const newDate = input.baselineDueDate ? new Date(input.baselineDueDate).toISOString().slice(0, 10) : null;
    addChange('baselineDueDate', oldDate, newDate);
  }
  if (input.baselineStartDate !== undefined) {
    const oldDate = oldRaw.baselineStartDate ? (oldRaw.baselineStartDate as Date).toISOString?.()?.slice(0, 10) : null;
    const newDate = input.baselineStartDate ? new Date(input.baselineStartDate).toISOString().slice(0, 10) : null;
    addChange('baselineStartDate', oldDate, newDate);
  }
  if (input.storyPoints !== undefined) addChange('storyPoints', oldRaw.storyPoints, input.storyPoints ?? undefined);
  if (input.timeEstimateMinutes !== undefined) addChange('timeEstimateMinutes', oldRaw.timeEstimateMinutes, input.timeEstimateMinutes ?? undefined);
  if (input.remainingEstimateMinutes !== undefined) addChange('remainingEstimateMinutes', oldRaw.remainingEstimateMinutes, input.remainingEstimateMinutes ?? undefined);
  if (input.checklist !== undefined && !arraysEqual(oldRaw.checklist as unknown[] | undefined, input.checklist)) {
    addChange('checklist', oldRaw.checklist, input.checklist);
  }
  if (input.fixVersion !== undefined) {
    const nextFix = normalizeFixVersionsInput(input.fixVersion);
    addChange('fixVersion', oldRaw.fixVersion, nextFix?.length ? nextFix : undefined);
  }
  if (input.affectsVersions !== undefined && !arraysEqual(oldRaw.affectsVersions as unknown[] | undefined, input.affectsVersions)) {
    addChange('affectsVersions', oldRaw.affectsVersions, input.affectsVersions);
  }
  if (input.parent !== undefined) addChange('parent', oldRaw.parent, input.parent || undefined);
  if (input.milestone !== undefined) addChange('milestone', oldRaw.milestone, input.milestone || undefined);

  const mergedIssue: Record<string, unknown> = { ...oldRaw, ...updateData };
  for (const field of Object.keys(unset)) delete mergedIssue[field];
  // A move on a board follows that board's column limits: refused in "enforce" mode, a warning in "log" mode.
  let wipWarning: WipWarning | null = null;
  if (input.wipBoard && input.status !== undefined && input.status !== oldDoc.status) {
    wipWarning = await checkWipOnMove(input.wipBoard, { ...oldRaw, _id: oldDoc._id, project: oldDoc.project, sprint: mergedIssue.sprint }, input.status);
  }
  // Clearing a field (unassigning, removing a due date) is a change too.
  if (authorId && (input.status !== undefined || Object.keys(updateData).length > 0 || Object.keys(unset).length > 0)) {
    const { getProjectPermissionsForUser } = await import('../../middleware/requireProjectPermission');
    const { assertIssueUpdateAllowedByRules } = await import('../stageEstimates/stageEstimate.service');
    const perms = await getProjectPermissionsForUser(String(oldDoc.project), authorId);
    await assertIssueUpdateAllowedByRules(
      id,
      String(oldDoc.project),
      oldRaw,
      mergedIssue,
      authorId,
      perms
    );
  }

  if (authorId && changes.length > 0) {
    await issueHistoryService.recordFieldChanges(id, authorId, changes);
    const fieldEvents: Array<[string, 'task_priority_changed' | 'task_due_date_changed' | 'task_moved_sprint' | 'task_estimate_changed', string]> = [
      ['priority', 'task_priority_changed', 'Priority changed'],
      ['dueDate', 'task_due_date_changed', 'Due date changed'],
      ['sprint', 'task_moved_sprint', 'Moved to another sprint'],
      ['timeEstimateMinutes', 'task_estimate_changed', 'Estimate changed'],
      ['storyPoints', 'task_estimate_changed', 'Estimate changed'],
    ];
    const sent = new Set<string>();
    for (const [field, eventKey, title] of fieldEvents) {
      const c = changes.find((x) => x.field === field);
      if (!c || sent.has(eventKey)) continue;
      sent.add(eventKey);
      notifyIssuePeople(id, eventKey, { title: `${title}: ${String(oldRaw.key ?? oldRaw.title ?? '')}`, body: `${String(c.fromValue ?? '—')} → ${String(c.toValue ?? '—')}` }, authorId);
    }
  }

  const updateOp = Object.keys(unset).length
    ? { $set: updateData, $unset: unset }
    : { $set: updateData };

  const expectedUpdatedAt = input.expectedUpdatedAt;
  const filter: Record<string, unknown> = { _id: id };
  if (expectedUpdatedAt) {
    filter.updatedAt = new Date(expectedUpdatedAt);
  }

  let issue = await Issue.findOneAndUpdate(filter, updateOp, { new: true, runValidators: true })
    .populate('reporter', 'name email')
    .populate('assignee', 'name email')
    .populate('project', 'name key')
    .populate('sprint', 'name status')
    .populate('parent', 'key title _id')
    .populate('milestone', 'name dueDate status')
    .lean();

  if (!issue && expectedUpdatedAt) {
    const current = await Issue.findById(id)
      .populate('reporter', 'name email')
      .populate('assignee', 'name email')
      .populate('project', 'name key')
      .populate('sprint', 'name status')
      .populate('parent', 'key title _id')
      .populate('milestone', 'name dueDate status')
      .lean();
    if (!current) return null;
    throw new ApiError(409, 'Issue was modified by someone else', {
      latest: mapIssue(current as Parameters<typeof mapIssue>[0]),
    });
  }

  if (!issue) return null;

  const issueWithKey = withIssueKey(issue as { _id: unknown; key?: string; project?: { key?: string } });
  const projectId = (issue.project as { _id?: unknown })?._id
    ? String((issue.project as { _id: unknown })._id)
    : String(issue.project);
  notifyProjectRefresh(projectId);

  if (authorId && syncOptions?.syncOrigin !== 'ado') {
    const issueKey = issueWithKey.key ?? '?';
    const notifySnapshot: issueNotification.IssueNotifySnapshot = {
      _id: id,
      key: issueKey,
      title: String(issue.title ?? ''),
      type: String(issue.type ?? 'Task'),
      status: String(issue.status ?? ''),
      project: issue.project as issueNotification.IssueNotifySnapshot['project'],
      assignee: issue.assignee as issueNotification.IssueNotifySnapshot['assignee'],
    };

    const assigneeChange = changes.find((c) => c.field === 'assignee');
    if (assigneeChange?.toValue) {
      issueNotification
        .notifyIssueAssigned({
          issue: notifySnapshot,
          assigneeUserId: String(assigneeChange.toValue),
          actorUserId: authorId,
        })
        .catch((err) => console.error('[issue] assign notify failed:', err));
    }

    if (assigneeChange && !assigneeChange.toValue && assigneeChange.fromValue) {
      issueNotification
        .notifyIssueUnassigned({
          issue: notifySnapshot,
          previousAssigneeUserId: String(assigneeChange.fromValue),
          actorUserId: authorId,
        })
        .catch((err) => console.error('[issue] unassign notify failed:', err));
    }

    const statusChange2 = changes.find((c) => c.field === 'status');
    if (statusChange2?.toValue && String(statusChange2.toValue) !== String(statusChange2.fromValue)) {
      const assignee = issue.assignee as { _id?: unknown } | null;
      const assigneeId = assignee?._id ? String(assignee._id) : null;
      issueNotification
        .notifyIssueStatusChanged({
          issue: { ...notifySnapshot, status: String(statusChange2.toValue) },
          fromStatus: String(statusChange2.fromValue ?? '—'),
          toStatus: String(statusChange2.toValue),
          assigneeUserId: assigneeId,
          actorUserId: authorId,
        })
        .catch((err) => console.error('[issue] status notify failed:', err));

      watchersService.notifyWatchers(id, authorId, {
        type: 'status_changed',
        title: `Status changed: ${issueKey}`,
        body: `${String(statusChange2.fromValue ?? '—')} → ${String(statusChange2.toValue)}`,
        meta: {
          issueId: id,
          issueKey,
          projectId,
          issueTitle: String(issue.title ?? ''),
          fromStatus: String(statusChange2.fromValue ?? '—'),
          toStatus: String(statusChange2.toValue),
        },
      }).catch(() => {});
    }
    const otherFieldChanges = changes.filter((c) => c.field !== 'status');
    if (otherFieldChanges.length > 0) {
      const summary = otherFieldChanges
        .slice(0, 4)
        .map((c) => `${c.field}`)
        .join(', ');
      watchersService.notifyWatchers(id, authorId, {
        type: 'field_changed',
        title: `Updated: ${issueKey}`,
        body: summary,
        meta: {
          issueId: id,
          issueKey,
          projectId,
          issueTitle: String(issue.title ?? ''),
          changes: otherFieldChanges.slice(0, 8).map((c) => ({
            field: c.field,
            from: c.fromValue,
            to: c.toValue,
          })),
        },
      }).catch(() => {});
    }
  }

  // Sync customer request status when issue status changes
  if (issue && input.status !== undefined) {
    const project2 = await Project.findById(
      (issue.project as { _id?: unknown })?._id
        ? String((issue.project as { _id: unknown })._id)
        : String(issue.project)
    )
      .select('statuses')
      .lean();
    const statuses = (project2 as { statuses?: Array<{ name: string; isClosed?: boolean }> })?.statuses ?? [];
    const { syncIssueStatus } = await import('../customer-portal/customer-request/customerRequest.service');
    syncIssueStatus(id, statuses, String(issue.status)).catch(() => {});
    // A closed ticket resolves the Monitor error groups linked to it (AUT-426).
    if (String(oldDoc.status) !== String(issue.status) && statuses.find((st) => st.name === String(issue.status))?.isClosed) {
      import('../monitor/query.service')
        .then((m) => m.resolveGroupsForClosedIssue(id))
        .catch((err) => console.error('[monitor] resolve groups on close failed:', err));
    }
  }

  if (syncOptions?.syncOrigin !== 'ado') {
    import('../integrations/ado/adoSync.service')
      .then((m) => m.syncIssueToAdo(id, { syncOrigin: 'taskflow' }))
      .catch((err) => console.error('[ado] outbound sync on update failed:', err));
  }

  if (issue) {
    const proj = issue.project as { _id?: unknown } | unknown;
    const pid = proj && typeof proj === 'object' && '_id' in (proj as object) ? String((proj as { _id: unknown })._id) : String(proj);
    const payload = {
      issueId: id,
      key: issue.key,
      title: issue.title,
      status: issue.status,
      priority: issue.priority,
      changedFields: Object.keys(updateData),
    };
    emitIssueEvent(pid, 'issue.updated', payload);
    if (input.status !== undefined && String(oldDoc.status) !== String(issue.status)) {
      emitIssueEvent(pid, 'issue.status_changed', { ...payload, fromStatus: oldDoc.status });
    }
  }

  if (issue && authorId) {
    import('../projectRules/projectRules.automation')
      .then((m) =>
        m.runIssueAutomations({
          trigger: 'issue.updated',
          issueId: id,
          actorId: authorId,
          oldIssue: oldDoc as unknown as Record<string, unknown>,
        })
      )
      .catch((err) => console.error('[automation] issue.updated failed:', err));
  }

  const enriched = await enrichIssueRecord(issue as Record<string, unknown>);
  return wipWarning ? { ...enriched, wipWarning } : enriched;
}

/** Moves the issue, everything attached to it and (as chosen) its subtasks to the project trash (AUT-121). */
export async function remove(id: string, userId: string, subtasks?: SubtaskChoice) {
  if (!mongoose.isValidObjectId(id) || !(await Issue.exists({ _id: id }))) return null;
  return trashIssues([id], userId, subtasks);
}

/**
 * Turn issue ids and keys (any case) into ids, limited to the given projects. Keeps order, drops repeats.
 * Anything malformed, unknown or in another project comes back in `unresolved`, so callers never cast a key to an id.
 */
async function resolveIssueRefs(
  refs: string[],
  projectIds: unknown[]
): Promise<{ ids: string[]; unresolved: string[] }> {
  const isId = (ref: string) => /^[a-f0-9]{24}$/i.test(ref);
  const clean = refs.map((r) => r.trim());
  const found = await Issue.find({
    project: { $in: projectIds },
    $or: [
      { _id: { $in: clean.filter(isId) } },
      { key: { $in: clean.filter((r) => !isId(r)).map((r) => r.toUpperCase()) } },
    ],
  })
    .select('_id key')
    .lean();
  const idOf = new Map<string, string>();
  for (const i of found) {
    const id = String(i._id);
    idOf.set(id, id);
    if (i.key) idOf.set(i.key.toUpperCase(), id);
  }
  const ids = new Set<string>();
  const unresolved: string[] = [];
  for (const ref of clean) {
    const id = isId(ref) ? idOf.get(ref.toLowerCase()) : idOf.get(ref.toUpperCase());
    if (id) ids.add(id);
    else unresolved.push(ref);
  }
  return { ids: [...ids], unresolved };
}

function unresolvedMessage(unresolved: string[]): string {
  const shown = unresolved.slice(0, 10).join(', ');
  const more = unresolved.length > 10 ? ` and ${unresolved.length - 10} more` : '';
  return `Issue(s) not found or access denied: ${shown}${more}`;
}

/** Who is changing issues in bulk: their global permissions and active workspace, as for the single-issue routes. */
export interface IssueActorAuth {
  permissions?: string[];
  organizationId?: string;
}

/**
 * The first project (of these issues) where the user lacks `permission`, or null when they hold it everywhere. The
 * same rule as the single-issue routes (requireIssuePermission → getProjectPermissionsForUser): bulk edit and delete
 * need the edit / delete permission in every project the issues belong to, not just membership (AUT-85).
 */
async function projectMissingPermission(projectIds: Iterable<string>, permission: string, userId: string, auth: IssueActorAuth): Promise<string | null> {
  for (const pid of new Set(projectIds)) {
    const perms = await getProjectPermissionsForUser(pid, userId, auth.permissions, auth.organizationId);
    if (!userHasPermission(perms, permission)) return pid;
  }
  return null;
}

/**
 * Older backlog drag order: put these issues in this order. Since AUT-75 it swaps their places in the project's
 * rank order (shared with the list and boards) and needs permission to edit issues in each project.
 */
/** Bulk changes refuse issues of archived projects (AUT-122): one message naming them, nothing changed. */
async function archivedProjectsError(issueIds: unknown[]): Promise<string | null> {
  const projectIds = await Issue.find({ _id: { $in: issueIds } }).distinct('project');
  const archived = await mongoose.model('Project').find({ _id: { $in: projectIds }, archived: true }).select('key').lean<Array<{ key: string }>>();
  return archived.length ? `${archived.map((p) => p.key).join(', ')} ${archived.length === 1 ? 'is' : 'are'} archived and read-only. Restore ${archived.length === 1 ? 'it' : 'them'} to make changes.` : null;
}

export async function updateBacklogOrder(
  issueRefs: string[],
  userId: string,
  auth: IssueActorAuth = {}
): Promise<{ updated: number; errors: string[] }> {
  if (issueRefs.length === 0) return { updated: 0, errors: [] };
  const userObjectId = new mongoose.Types.ObjectId(userId);
  const projectIds = await ProjectMember.find({ user: userObjectId }).distinct('project');
  if (projectIds.length === 0) return { updated: 0, errors: ['Access denied'] };

  const { ids: issueIds, unresolved } = await resolveIssueRefs(issueRefs, projectIds);
  if (unresolved.length > 0) return { updated: 0, errors: [unresolvedMessage(unresolved)] };
  const archivedError = await archivedProjectsError(issueIds);
  if (archivedError) return { updated: 0, errors: [archivedError] };

  const issues = await Issue.find({ _id: { $in: issueIds }, project: { $in: projectIds } })
    .select('_id project')
    .lean();
  const byProject = new Map<string, string[]>();
  const projectOf = new Map(issues.map((i) => [String(i._id), String(i.project)]));
  for (const id of issueIds) {
    const pid = projectOf.get(id);
    if (!pid) continue;
    byProject.set(pid, [...(byProject.get(pid) ?? []), id]);
  }
  if (await projectMissingPermission(byProject.keys(), PROJECT_PERMISSIONS.ISSUE.ISSUE.UPDATE, userId, auth)) {
    return { updated: 0, errors: ['You do not have permission to reorder issues in this project'] };
  }
  let updated = 0;
  for (const [pid, ids] of byProject) {
    updated += await reorderWithinSlots(ids, pid);
    notifyProjectRefresh(pid);
  }
  return { updated, errors: [] };
}

export interface BulkUpdateInput {
  status?: string;
  assignee?: string | null;
  sprint?: string | null;
  storyPoints?: number | null;
  labels?: string[];
  type?: string;
  priority?: string;
  fixVersion?: string[] | string | null;
  affectsVersions?: string[];
  milestone?: string | null;
  dueDate?: string | null;
  startDate?: string | null;
  timeEstimateMinutes?: number | null;
  parent?: string | null;
}

/** Project rules apply to each issue of a bulk edit as they do to a single edit (AUT-94). One blocked issue stops all of it. */
async function assertBulkAllowedByRules(issueIds: string[], set: Record<string, unknown>, unset: string[], userId: string, auth: IssueActorAuth): Promise<void> {
  const projects = await Issue.distinct('project', { _id: { $in: issueIds } });
  const ruled = await Project.find({ _id: { $in: projects }, projectRules: { $elemMatch: { enabled: true, trigger: 'issue.updated' } } }).distinct('_id');
  if (!ruled.length) return;
  const { assertIssueUpdateAllowedByRules } = await import('../stageEstimates/stageEstimate.service');
  const permsOf = new Map<string, string[]>();
  for (const pid of ruled.map(String)) permsOf.set(pid, await getProjectPermissionsForUser(pid, userId, auth.permissions, auth.organizationId));
  for (const old of (await Issue.find({ _id: { $in: issueIds }, project: { $in: ruled } }).lean()) as unknown as Record<string, unknown>[]) {
    const next: Record<string, unknown> = { ...old, ...set };
    for (const field of unset) delete next[field];
    const pid = String(old.project);
    try {
      await assertIssueUpdateAllowedByRules(String(old._id), pid, old, next, userId, permsOf.get(pid) ?? []);
    } catch (err) {
      if (err instanceof ApiError && err.statusCode === 403) throw new ApiError(403, `${String(old.key ?? 'Issue')}: ${err.message.replace(/\.$/, '')}. Nothing was changed.`);
      throw err;
    }
  }
}

export async function bulkUpdate(
  issueRefs: string[],
  updates: BulkUpdateInput,
  userId: string,
  auth: IssueActorAuth = {}
): Promise<{ updated: number; errors: string[] }> {
  if (issueRefs.length === 0) return { updated: 0, errors: [] };
  const userObjectId = new mongoose.Types.ObjectId(userId);
  const allowedProjectIds = await ProjectMember.find({ user: userObjectId }).distinct('project');
  if (allowedProjectIds.length === 0) return { updated: 0, errors: ['Access denied'] };

  const { ids: issueIds, unresolved } = await resolveIssueRefs(issueRefs, allowedProjectIds);
  if (unresolved.length > 0) return { updated: 0, errors: [unresolvedMessage(unresolved)] };
  const archivedError = await archivedProjectsError(issueIds);
  if (archivedError) return { updated: 0, errors: [archivedError] };

  const issuesBefore = await Issue.find({ _id: { $in: issueIds }, project: { $in: allowedProjectIds } })
    .select('_id key title type status assignee project')
    .populate('project', 'name key')
    .lean();
  const denied = await projectMissingPermission(
    issuesBefore.map((i) => String((i.project as { _id?: unknown })?._id ?? i.project)),
    PROJECT_PERMISSIONS.ISSUE.ISSUE.UPDATE,
    userId,
    auth
  );
  if (denied) throw new ApiError(403, `You do not have permission to edit issues in ${projectLabel(issuesBefore, denied)}`);

  const updateData: Record<string, unknown> = {};
  const unset: Record<string, 1> = {};
  if (updates.status !== undefined) updateData.status = updates.status;
  if (updates.assignee !== undefined) {
    if (updates.assignee === null || updates.assignee === '') unset.assignee = 1;
    else updateData.assignee = updates.assignee;
  }
  if (updates.sprint !== undefined) {
    if (updates.sprint === null || updates.sprint === '') unset.sprint = 1;
    else updateData.sprint = updates.sprint;
  }
  if (updates.storyPoints !== undefined) {
    if (updates.storyPoints === null) unset.storyPoints = 1;
    else updateData.storyPoints = updates.storyPoints;
  }
  if (updates.labels !== undefined) updateData.labels = updates.labels;
  if (updates.type !== undefined) updateData.type = updates.type;
  if (updates.priority !== undefined) updateData.priority = updates.priority;
  if (updates.fixVersion !== undefined) {
    const fixVersions = normalizeFixVersionsInput(updates.fixVersion);
    if (!fixVersions?.length) unset.fixVersion = 1;
    else updateData.fixVersion = fixVersions;
  }
  if (updates.affectsVersions !== undefined) updateData.affectsVersions = updates.affectsVersions;
  if (updates.milestone !== undefined) {
    if (updates.milestone === null || updates.milestone === '') unset.milestone = 1;
    else updateData.milestone = updates.milestone;
  }
  if (updates.dueDate !== undefined) {
    if (updates.dueDate === null || updates.dueDate === '') unset.dueDate = 1;
    else updateData.dueDate = new Date(updates.dueDate);
  }
  if (updates.startDate !== undefined) {
    if (updates.startDate === null || updates.startDate === '') unset.startDate = 1;
    else updateData.startDate = new Date(updates.startDate);
  }
  if (updates.timeEstimateMinutes !== undefined) {
    if (updates.timeEstimateMinutes === null) unset.timeEstimateMinutes = 1;
    else updateData.timeEstimateMinutes = updates.timeEstimateMinutes;
  }
  if (updates.parent !== undefined) {
    if (updates.parent === null || updates.parent === '') unset.parent = 1;
    else updateData.parent = updates.parent;
  }
  if (updates.status !== undefined) updateData.boardColumn = updates.status;

  if (updates.parent !== undefined && updates.parent) {
    for (const before of issuesBefore) {
      const projectId = String(
        (before.project as { _id?: unknown })?._id ?? before.project
      );
      await validateParent(updates.parent, projectId, String(before._id));
    }
  }

  const updateOp = Object.keys(unset).length
    ? { $set: updateData, $unset: unset }
    : { $set: updateData };

  await assertBulkAllowedByRules(issuesBefore.map((i) => String(i._id)), updateData, Object.keys(unset), userId, auth);

  const result = await Issue.updateMany({ _id: { $in: issueIds } }, updateOp);
  const updated = result.modifiedCount;

  for (const before of issuesBefore) {
    const issueId = String(before._id);
    const snapshot: issueNotification.IssueNotifySnapshot = {
      _id: issueId,
      key: String(before.key ?? issueId),
      title: String(before.title ?? ''),
      type: String(before.type ?? 'Task'),
      status:
        updates.status !== undefined ? String(updates.status) : String(before.status ?? DEFAULT_STATUS),
      project: before.project as issueNotification.IssueNotifySnapshot['project'],
      assignee: before.assignee as issueNotification.IssueNotifySnapshot['assignee'],
    };

    if (updates.assignee !== undefined) {
      const oldAssigneeId = before.assignee ? String(before.assignee) : null;
      const newAssigneeId =
        updates.assignee === null || updates.assignee === ''
          ? null
          : String(updates.assignee);
      if (newAssigneeId && newAssigneeId !== oldAssigneeId) {
        issueNotification
          .notifyIssueAssigned({
            issue: { ...snapshot, assignee: newAssigneeId },
            assigneeUserId: newAssigneeId,
            actorUserId: userId,
          })
          .catch((err) => console.error('[issue] bulk assign notify failed:', err));
      }
      if (oldAssigneeId && !newAssigneeId) {
        issueNotification
          .notifyIssueUnassigned({
            issue: snapshot,
            previousAssigneeUserId: oldAssigneeId,
            actorUserId: userId,
          })
          .catch((err) => console.error('[issue] bulk unassign notify failed:', err));
      }
    }

    if (updates.status !== undefined && String(before.status) !== String(updates.status)) {
      const assigneeId =
        updates.assignee !== undefined
          ? updates.assignee === null || updates.assignee === ''
            ? null
            : String(updates.assignee)
          : before.assignee
            ? String(before.assignee)
            : null;
      issueNotification
        .notifyIssueStatusChanged({
          issue: snapshot,
          fromStatus: String(before.status ?? '—'),
          toStatus: String(updates.status),
          assigneeUserId: assigneeId,
          actorUserId: userId,
        })
        .catch((err) => console.error('[issue] bulk status notify failed:', err));
    }
  }

  for (const id of issueIds) {
    const changes: Array<{ field: string; fromValue: unknown; toValue: unknown }> = [];
    if (updates.status !== undefined) changes.push({ field: 'status', fromValue: null, toValue: updates.status });
    if (updates.assignee !== undefined) changes.push({ field: 'assignee', fromValue: null, toValue: updates.assignee || undefined });
    if (updates.sprint !== undefined) changes.push({ field: 'sprint', fromValue: null, toValue: updates.sprint || undefined });
    if (updates.storyPoints !== undefined) changes.push({ field: 'storyPoints', fromValue: null, toValue: updates.storyPoints ?? undefined });
    if (updates.labels !== undefined) changes.push({ field: 'labels', fromValue: null, toValue: updates.labels });
    if (updates.type !== undefined) changes.push({ field: 'type', fromValue: null, toValue: updates.type });
    if (updates.priority !== undefined) changes.push({ field: 'priority', fromValue: null, toValue: updates.priority });
    if (updates.fixVersion !== undefined) changes.push({ field: 'fixVersion', fromValue: null, toValue: updates.fixVersion || undefined });
    if (updates.affectsVersions !== undefined) {
      changes.push({ field: 'affectsVersions', fromValue: null, toValue: updates.affectsVersions });
    }
    if (updates.milestone !== undefined) {
      changes.push({ field: 'milestone', fromValue: null, toValue: updates.milestone || undefined });
    }
    if (updates.dueDate !== undefined) {
      changes.push({ field: 'dueDate', fromValue: null, toValue: updates.dueDate || undefined });
    }
    if (updates.startDate !== undefined) {
      changes.push({ field: 'startDate', fromValue: null, toValue: updates.startDate || undefined });
    }
    if (updates.timeEstimateMinutes !== undefined) {
      changes.push({
        field: 'timeEstimateMinutes',
        fromValue: null,
        toValue: updates.timeEstimateMinutes ?? undefined,
      });
    }
    if (updates.parent !== undefined) {
      changes.push({ field: 'parent', fromValue: null, toValue: updates.parent || undefined });
    }
    if (changes.length > 0) {
      await issueHistoryService.recordFieldChanges(id, userId, changes);
    }
  }

  // project is populated here: refresh by its id (String() of the object reached no board).
  const affectedProjectIds = [...new Set(issuesBefore.map((i) => String((i.project as { _id?: unknown })?._id ?? i.project)))];
  for (const pid of affectedProjectIds) notifyProjectRefresh(pid);
  return { updated, errors: [] };
}

/** "project APP" for messages, from issues populated with their project. */
function projectLabel(issues: Array<{ project?: unknown }>, projectId: string): string {
  const p = issues.map((i) => i.project as { _id?: unknown; key?: string } | undefined).find((x) => String(x?._id ?? x) === projectId);
  return p?.key ? `project ${p.key}` : 'one of these projects';
}

export async function bulkDelete(issueRefs: string[], userId: string, auth: IssueActorAuth = {}, subtasks?: SubtaskChoice): Promise<{ deleted: number; detached?: number; errors: string[] }> {
  if (issueRefs.length === 0) return { deleted: 0, errors: [] };
  const userObjectId = new mongoose.Types.ObjectId(userId);
  const allowedProjectIds = await ProjectMember.find({ user: userObjectId }).distinct('project');
  if (allowedProjectIds.length === 0) return { deleted: 0, errors: ['Access denied'] };

  const { ids: issueIds, unresolved } = await resolveIssueRefs(issueRefs, allowedProjectIds);
  if (unresolved.length > 0) return { deleted: 0, errors: [unresolvedMessage(unresolved)] };
  const archivedError = await archivedProjectsError(issueIds);
  if (archivedError) return { deleted: 0, errors: [archivedError] };

  const issues = await Issue.find({ _id: { $in: issueIds }, project: { $in: allowedProjectIds } })
    .select('_id project')
    .populate('project', 'key')
    .lean();
  const denied = await projectMissingPermission(
    issues.map((i) => String((i.project as { _id?: unknown })?._id ?? i.project)),
    PROJECT_PERMISSIONS.ISSUE.ISSUE.DELETE,
    userId,
    auth
  );
  if (denied) throw new ApiError(403, `You do not have permission to delete issues in ${projectLabel(issues, denied)}`);

  // Subtasks deleted along with a picked issue need the same right in their project.
  const groups = await planDelete(issueIds, subtasks);
  const extra = groups.flatMap((g) => g.deleteIds).filter((id) => !issueIds.includes(id));
  if (extra.length) {
    const others = await Issue.find({ _id: { $in: extra } }).select('project').populate('project', 'key').lean();
    const deniedSub = await projectMissingPermission(others.map((i) => String((i.project as { _id?: unknown })?._id ?? i.project)), PROJECT_PERMISSIONS.ISSUE.ISSUE.DELETE, userId, auth);
    if (deniedSub) throw new ApiError(403, `Some subtasks are in ${projectLabel(others, deniedSub)}, where you cannot delete issues. Detach them instead.`);
  }
  const result = await trashIssues(issueIds, userId, subtasks);
  return { deleted: result.deleted, detached: result.detached, errors: [] };
}

export async function findByProjectAndKey(projectId: string, key: string): Promise<unknown | null> {
  const issue = await Issue.findOne({ project: projectId, key: String(key).trim().toUpperCase() })
    .populate('reporter', 'name email')
    .populate('assignee', 'name email')
    .populate('project', 'name key')
    .populate('sprint', 'name status')
    .populate('parent', 'key title _id')
    .lean();
  return issue ? mapIssue(issue as Record<string, unknown>) : null;
}

export interface SearchIssuesOptions {
  projectId: string;
  q: string;
  page?: number;
  limit?: number;
}

export async function search(
  opts: SearchIssuesOptions
): Promise<PaginatedResult<unknown>> {
  const { projectId, q, page = 1, limit = 10 } = opts;
  const safeLimit = Math.min(Math.max(1, limit), 20);
  const skip = (page - 1) * safeLimit;

  const filter: Record<string, unknown> = { project: projectId };
  if (q && q.trim()) {
    const trimmed = q.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(trimmed, 'i');
    filter.$or = [
      { key: regex },
      { title: regex },
    ];
  }

  const [data, total] = await Promise.all([
    Issue.find(filter)
      .populate('assignee', 'name email')
      .populate('project', 'name key')
      .sort({ key: 1 })
      .lean()
      .skip(skip)
      .limit(safeLimit),
    Issue.countDocuments(filter),
  ]);

  return {
    data: (
      data as Array<{ _id: unknown; key?: string; project?: { key?: string } | unknown }>
    ).map((row) => mapIssue(row as Record<string, unknown>)),
    total,
    page,
    limit: safeLimit,
    totalPages: Math.ceil(total / safeLimit) || 1,
  };
}

export interface SearchGlobalOptions {
  userId: string;
  q: string;
  page?: number;
  limit?: number;
  excludeIssueId?: string;
  scope?: IssueListScope;
}

export async function searchGlobal(
  opts: SearchGlobalOptions
): Promise<PaginatedResult<unknown>> {
  const { userId, q, page = 1, limit = 10, excludeIssueId } = opts;
  const projectIds = await listableProjectIds(userId, opts.scope);
  if (projectIds.length === 0) {
    return { data: [], total: 0, page, limit, totalPages: 0 };
  }

  const safeLimit = Math.min(Math.max(1, limit), 20);
  const skip = (page - 1) * safeLimit;

  const filter: Record<string, unknown> = { project: { $in: projectIds } };
  if (excludeIssueId) filter._id = { $ne: excludeIssueId };
  if (q && q.trim()) {
    const trimmed = q.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(trimmed, 'i');
    filter.$or = [
      { key: regex },
      { title: regex },
    ];
  }

  const [data, total] = await Promise.all([
    Issue.find(filter)
      .populate('assignee', 'name email')
      .populate('project', 'name key')
      .sort({ key: 1 })
      .lean()
      .skip(skip)
      .limit(safeLimit),
    Issue.countDocuments(filter),
  ]);

  return {
    data: (
      data as Array<{ _id: unknown; key?: string; project?: { key?: string } | unknown }>
    ).map((row) => mapIssue(row as Record<string, unknown>)),
    total,
    page,
    limit: safeLimit,
    totalPages: Math.ceil(total / safeLimit) || 1,
  };
}

function parseOptionalBool(v: string | undefined): boolean | undefined {
  if (v === 'true') return true;
  if (v === 'false') return false;
  return undefined;
}

function parseDueDatePreset(v: string | undefined): ListIssuesFilters['dueDatePreset'] {
  if (v === 'overdue' || v === 'today' || v === 'this_week') return v;
  return undefined;
}

export function queryToFilters(query: ListIssuesQuery): ListIssuesFilters {
  return {
    project: query.project,
    status: query.status,
    statusExclude: query.statusExclude,
    assignee: query.assignee,
    reporter: query.reporter,
    sprint: query.sprint,
    milestone: query.milestone,
    type: query.type,
    priority: query.priority,
    labels: query.labels,
    storyPoints: query.storyPoints,
    hasStoryPoints: query.hasStoryPoints === 'true' ? true : query.hasStoryPoints === 'false' ? false : undefined,
    hasEstimate: query.hasEstimate === 'true' ? true : query.hasEstimate === 'false' ? false : undefined,
    fixVersion: query.fixVersion,
    affectsVersions: query.affectsVersions,
    hasParent: parseOptionalBool(query.hasParent),
    hasDueDate: parseOptionalBool(query.hasDueDate),
    dueDatePreset: parseDueDatePreset(query.dueDate),
    hasStartDate: parseOptionalBool(query.hasStartDate),
    unassigned: query.unassigned === 'true' ? true : undefined,
    q: query.q,
    sort: query.sort === 'rank' ? 'rank' : undefined,
  };
}

export interface FindByJqlOptions {
  jql: string;
  userId: string;
  page?: number;
  limit?: number;
  scope?: IssueListScope;
}

/** A `{ … }` object literal, not a RegExp, Date, ObjectId or other class instance. */
function isPlainObject(node: unknown): node is Record<string, unknown> {
  if (!node || typeof node !== 'object') return false;
  const proto = Object.getPrototypeOf(node);
  return proto === Object.prototype || proto === null;
}

/**
 * JQL may name projects by key or name ("project = APP"); turn those into the ids of the
 * viewer's projects. Unknown names match nothing instead of failing the query.
 */
export async function resolveJqlProjects(
  filter: Record<string, unknown>,
  projectIds: unknown[]
): Promise<Record<string, unknown>> {
  const names = new Set<string>();
  const collect = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(collect);
    if (!isPlainObject(node)) return;
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (k === 'project') {
        const op = v as { $in?: unknown[]; $nin?: unknown[]; $ne?: unknown } | unknown;
        const o = op as { $in?: unknown[]; $nin?: unknown[]; $ne?: unknown } | null;
        // "project = APP", "project != APP" (AUT-79), "project in (...)", "project not in (...)".
        const values = typeof op === 'string' ? [op] : [...(o?.$in ?? []), ...(o?.$nin ?? []), ...(o && '$ne' in o ? [o.$ne] : [])];
        for (const x of values) if (typeof x === 'string' && !mongoose.Types.ObjectId.isValid(x)) names.add(x);
      } else collect(v);
    }
  };
  collect(filter);
  if (!names.size) return filter;

  const projects = await Project.find({ _id: { $in: projectIds } }).select('key name').lean();
  const idFor = (name: string) => {
    const lower = name.toLowerCase();
    const hit = projects.find((p) => p.key?.toLowerCase() === lower || p.name?.toLowerCase() === lower);
    // An id no project has, so the condition matches nothing.
    return hit ? hit._id : new mongoose.Types.ObjectId('000000000000000000000000');
  };
  const map = (x: unknown) => (typeof x === 'string' && names.has(x) ? idFor(x) : x);
  const rewrite = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(rewrite);
    // Only plain objects are rebuilt: RegExps (text search), Dates, ObjectIds and the like pass through
    // unchanged, since Object.entries would turn them into {} (AUT-80).
    if (!isPlainObject(node)) return node;
    return Object.fromEntries(
      Object.entries(node as Record<string, unknown>).map(([k, v]) => {
        if (k !== 'project') return [k, rewrite(v)];
        if (typeof v === 'string') return [k, map(v)];
        const op = v as Record<string, unknown>;
        return [k, Object.fromEntries(Object.entries(op).map(([o, list]) => [o, Array.isArray(list) ? list.map(map) : map(list)]))];
      })
    );
  };
  return rewrite(filter) as Record<string, unknown>;
}

export async function findByJql(opts: FindByJqlOptions): Promise<PaginatedResult<unknown>> {
  const { jql, userId, page = 1, limit = 20 } = opts;
  const projectIds = await listableProjectIds(userId, opts.scope);
  if (projectIds.length === 0) {
    return { data: [], total: 0, page, limit, totalPages: 0 };
  }

  const { filter: parsed, order } = parseJql(jql, userId);
  const jqlFilter = await resolveJqlProjects(parsed, projectIds);
  const scopeFilter = { project: { $in: projectIds } };
  const filter = Object.keys(jqlFilter).length > 0
    ? { $and: [scopeFilter, jqlFilter] }
    : scopeFilter;

  const safeLimit = Math.min(Math.max(1, limit), 100);
  const skip = (page - 1) * safeLimit;
  const sortObj: Record<string, 1 | -1> = order
    ? { [order.field]: order.direction }
    : { createdAt: -1 };

  const [data, total] = await Promise.all([
    Issue.find(filter)
      .populate('reporter', 'name email')
      .populate('assignee', 'name email')
      .populate('project', 'name key')
      .populate('sprint', 'name status')
      .populate('parent', 'key title _id')
      .sort(sortObj)
      .lean()
      .skip(skip)
      .limit(safeLimit),
    Issue.countDocuments(filter),
  ]);

  return {
    data: (
      data as Array<{ _id: unknown; key?: string; project?: { key?: string } | unknown }>
    ).map((row) => mapIssue(row as Record<string, unknown>)),
    total,
    page,
    limit: safeLimit,
    totalPages: Math.ceil(total / safeLimit) || 1,
  };
}

export type LabelFacet = { label: string; count: number };

export type QuickFilterCountsResult = {
  my: number;
  open: number;
  all: number;
  myOpenLabels: LabelFacet[];
  openLabels: LabelFacet[];
  allLabels: LabelFacet[];
};

async function aggregateIssueLabelCounts(match: Record<string, unknown>): Promise<LabelFacet[]> {
  const rows = await Issue.aggregate<{ _id: string; count: number }>([
    { $match: match },
    { $unwind: '$labels' },
    { $match: { labels: { $type: 'string', $ne: '' } } },
    { $group: { _id: '$labels', count: { $sum: 1 } } },
    { $sort: { count: -1, _id: 1 } },
    { $limit: 40 },
  ]);
  return rows.map((r) => ({ label: String(r._id), count: r.count }));
}

async function buildQuickFilterScope(
  userId: string,
  projectId?: string,
  scope: IssueListScope = {}
): Promise<{ projectFilter: Record<string, unknown>; notClosedFilter: Record<string, unknown> } | null> {
  const projectIds = await listableProjectIds(userId, scope, projectId ? [projectId] : []);
  if (projectIds.length === 0) return null;
  const projectFilter: Record<string, unknown> = { project: projectId ? projectIds[0] : { $in: projectIds } };

  let closedStatuses: string[] = [];
  if (projectId) {
    closedStatuses = await getClosedStatusNamesForProject(projectId);
  } else {
    const projects = await Project.find({ _id: { $in: projectIds } }).select('statuses').lean();
    const fromDb = new Set<string>();
    for (const p of projects) {
      let names = getClosedStatusNamesFromStatuses((p as { statuses?: Array<{ name?: string; isClosed?: boolean }> }).statuses);
      if (names.length === 0) names = [...LEGACY_CLOSED_STATUS_NAMES];
      names.forEach((n) => fromDb.add(n));
    }
    closedStatuses = Array.from(fromDb);
  }
  if (closedStatuses.length === 0) closedStatuses = [...LEGACY_CLOSED_STATUS_NAMES];
  const loweredClosed = closedStatuses.map((s) => s.trim().toLowerCase()).filter(Boolean);

  const notClosedFilter = {
    $expr: {
      $not: {
        $in: [{ $toLower: { $ifNull: ['$status', ''] } }, loweredClosed],
      },
    },
  };

  return { projectFilter, notClosedFilter };
}

export async function getQuickFilterCounts(userId: string, projectId?: string, listScope: IssueListScope = {}): Promise<QuickFilterCountsResult> {
  const scope = await buildQuickFilterScope(userId, projectId, listScope);
  if (!scope) return { my: 0, open: 0, all: 0, myOpenLabels: [], openLabels: [], allLabels: [] };

  const { projectFilter, notClosedFilter } = scope;

  const openMatch = { ...projectFilter, ...notClosedFilter };
  const myMatch = { ...openMatch, assignee: userId };

  const [all, open, my, myOpenLabels, openLabels, allLabels] = await Promise.all([
    Issue.countDocuments(projectFilter),
    Issue.countDocuments(openMatch),
    Issue.countDocuments(myMatch),
    aggregateIssueLabelCounts(myMatch),
    aggregateIssueLabelCounts(openMatch),
    aggregateIssueLabelCounts(projectFilter),
  ]);

  return { my, open, all, myOpenLabels, openLabels, allLabels };
}
