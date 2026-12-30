import { Request, Response } from 'express';
import type { AuthPayload } from '../../types/express';
import { asyncHandler } from '../../utils/asyncHandler';
import { validate } from '../../middleware/validate';
import { projectsValidation } from './projects.validation';
import { draftReleaseNotes } from './releaseNotes/releaseNotes.service';
import { aiActor } from '../ai/ai.guards';
import * as projectsService from './projects.service';
import * as workLogsService from '../workLogs/workLogs.service';
import * as projectInvitationsService from './projectInvitations.service';
import * as sprintReportsService from '../sprints/sprintReports.service';
import { getProjectPermissionsForUser, seesAllProjects } from '../../middleware/requireProjectPermission';
import { ApiError } from '../../utils/ApiError';
import { ProjectMember } from './projectMember.model';
import { logAudit } from '../auditLogs/logAudit';
import { isProjectArchived, parseArchivedFilter, setProjectArchived } from './projectArchive';
import * as analyticsService from '../analytics/analytics.service';
import * as issueGraphService from '../issues/issueGraph.service';
import * as stageEstimateService from '../stageEstimates/stageEstimate.service';
import { dryRunHandler, enableEstimateApproval } from '../projectRules/projectRules.controller';

export async function createProject(req: Request & { user?: AuthPayload }, res: Response): Promise<void> {
  const creatorId = req.user?.id;
  if (!creatorId) throw new ApiError(401, 'Unauthorized');
  const activeOrg = req.activeOrganizationId;
  if (!activeOrg) throw new ApiError(400, 'Active workspace is required');
  const project = await projectsService.create(req.body, creatorId, activeOrg);
  const proj = project as unknown as { _id?: string; name?: string; key?: string };
  logAudit({
    userId: creatorId,
    action: 'create',
    resourceType: 'project',
    resourceId: proj._id ? String(proj._id) : undefined,
    projectId: proj._id ? String(proj._id) : undefined,
    meta: { name: proj.name, key: proj.key },
    ip: (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.socket?.remoteAddress,
  });
  analyticsService.logEvent(creatorId, 'project_create', 'project', proj._id ? String(proj._id) : undefined).catch(() => {});
  res.status(201).json({ success: true, data: project });
}

/** May see any project of the workspace without being a member. */
function seesEveryProject(req: Request & { user?: AuthPayload }): boolean {
  // The PA acting as itself (owner context, no signed-in human) works across the whole workspace.
  const serviceActor = req.paContext?.actor === 'owner' && !req.paContext.onBehalfOf;
  return serviceActor || seesAllProjects(req.user?.permissions ?? []);
}

export async function getProjects(req: Request & { user?: AuthPayload }, res: Response): Promise<void> {
  const userId = req.user?.id;
  const permissions = req.user?.permissions ?? [];
  if (!userId) throw new ApiError(401, 'Unauthorized');
  const page = parseInt(String(req.query.page), 10) || 1;
  const limit = Math.min(parseInt(String(req.query.limit), 10) || 20, 100);
  const activeOrg = req.activeOrganizationId;
  if (!activeOrg) throw new ApiError(400, 'Active workspace is required');
  // fields=summary: key, name, lead and archive state only, for lists and pickers (AUT-284); q: name or key contains.
  const shape = { summary: req.query.fields === 'summary', q: typeof req.query.q === 'string' ? req.query.q : undefined };
  const result = await projectsService.findAllForUser(userId, permissions, activeOrg, { page, limit }, seesEveryProject(req), parseArchivedFilter(req.query.archived), shape);
  res.status(200).json({ success: true, data: result });
}

export async function getProjectById(req: Request & { user?: AuthPayload }, res: Response): Promise<void> {
  const activeOrg = req.activeOrganizationId;
  if (!activeOrg) throw new ApiError(400, 'Active workspace is required');
  const project = await projectsService.findById(req.params.id, activeOrg);
  if (!project) throw new ApiError(404, 'Project not found');
  // The same people who find it in their project list (AUT-90).
  if (!seesEveryProject(req) && !(await ProjectMember.exists({ project: req.params.id, user: req.user?.id }))) {
    throw new ApiError(403, 'You are not a member of this project');
  }
  res.status(200).json({ success: true, data: project });
}

export async function getResolvedCustomFields(req: Request, res: Response): Promise<void> {
  const activeOrg = req.activeOrganizationId;
  if (!activeOrg) throw new ApiError(400, 'Active workspace is required');
  const issueType = String(req.query.issueType ?? '');
  const data = await projectsService.getResolvedCustomFields(
    req.params.id,
    issueType,
    activeOrg
  );
  res.status(200).json({ success: true, data });
}

export async function getMyPermissions(req: Request & { user?: AuthPayload }, res: Response): Promise<void> {
  const userId = req.user?.id;
  if (!userId) throw new ApiError(401, 'Unauthorized');
  const projectId = req.params.id;
  const permissions = await getProjectPermissionsForUser(
    projectId,
    userId,
    req.user?.permissions ?? [],
    req.activeOrganizationId
  );
  // Archived projects are read-only (AUT-122): the client hides everything that changes them.
  res.status(200).json({ success: true, data: { permissions, archived: await isProjectArchived(projectId) } });
}

export async function saveSettingsTemplate(req: Request & { user?: AuthPayload }, res: Response): Promise<void> {
  const userId = req.user?.id;
  const activeOrg = req.activeOrganizationId;
  if (!activeOrg) throw new ApiError(400, 'Active workspace is required');
  const created = await projectsService.saveAsTemplate(req.params.id, req.body, activeOrg);
  if (!created) throw new ApiError(404, 'Project not found');
  const c = created as { _id?: unknown; name?: string };
  if (userId && c._id) {
    logAudit({
      userId,
      action: 'create',
      resourceType: 'projectTemplate',
      resourceId: String(c._id),
      projectId: req.params.id,
      meta: { name: c.name },
      ip: (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.socket?.remoteAddress,
    });
  }
  res.status(201).json({ success: true, data: created });
}

export async function updateProject(req: Request & { user?: AuthPayload }, res: Response): Promise<void> {
  const userId = req.user?.id;
  const activeOrg = req.activeOrganizationId;
  if (!activeOrg) throw new ApiError(400, 'Active workspace is required');
  const project = await projectsService.update(req.params.id, req.body, activeOrg, (req as Request & { user?: { id: string } }).user?.id);
  if (!project) throw new ApiError(404, 'Project not found');
  if (userId) {
    const proj = project as { name?: string; key?: string };
    logAudit({
      userId,
      action: 'update',
      resourceType: 'project',
      resourceId: req.params.id,
      projectId: req.params.id,
      meta: { name: proj.name, key: proj.key },
      ip: (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.socket?.remoteAddress,
    });
  }
  res.status(200).json({ success: true, data: project });
}

/** Archive (read-only, hidden from lists) or restore a project (AUT-122). */
async function setArchived(req: Request & { user?: AuthPayload }, res: Response, archived: boolean): Promise<void> {
  const userId = req.user?.id;
  if (!userId) throw new ApiError(401, 'Unauthorized');
  const activeOrg = req.activeOrganizationId;
  if (!activeOrg) throw new ApiError(400, 'Active workspace is required');
  const ip = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.socket?.remoteAddress;
  const data = await setProjectArchived(req.params.id, activeOrg, archived, userId, ip);
  res.status(200).json({ success: true, data });
}

export const archiveProject = (req: Request & { user?: AuthPayload }, res: Response) => setArchived(req, res, true);
export const restoreProject = (req: Request & { user?: AuthPayload }, res: Response) => setArchived(req, res, false);

export async function deleteProject(req: Request, res: Response): Promise<void> {
  const activeOrg = req.activeOrganizationId;
  if (!activeOrg) throw new ApiError(400, 'Active workspace is required');
  const deleted = await projectsService.remove(req.params.id, activeOrg);
  if (!deleted) throw new ApiError(404, 'Project not found');
  res.status(200).json({ success: true, data: { message: 'Project deleted' } });
}

export async function releaseVersion(req: Request & { user?: { id: string } }, res: Response): Promise<void> {
  const projectId = req.params.id;
  const activeOrg = req.activeOrganizationId;
  if (!activeOrg) throw new ApiError(400, 'Active workspace is required');
  const { versionId, environmentId, issueIds } = req.body;
  const result = await projectsService.releaseVersionToEnvironment(
    projectId,
    versionId,
    environmentId,
    issueIds,
    activeOrg,
    req.user?.id
  );
  // Draft the release notes for the three audiences in the background (AUT-118). A person edits and publishes them.
  if (req.user?.id) {
    void draftReleaseNotes(aiActor(req as never), projectId, versionId, environmentId).catch((err) => console.error('[release notes] draft on release failed', err));
  }
  res.status(200).json({ success: true, data: result });
}

export async function inviteToProject(req: Request & { user?: AuthPayload }, res: Response): Promise<void> {
  const userId = req.user?.id;
  if (!userId) throw new ApiError(401, 'Unauthorized');
  const projectId = req.params.id;
  const { email, roleId, designationId } = req.body as { email: string; roleId?: string; designationId?: string };
  const data = await projectInvitationsService.inviteToProject(projectId, email, userId, roleId, designationId);
  logAudit({
    userId,
    action: 'invite',
    resourceType: 'project',
    resourceId: projectId,
    projectId,
    meta: { email },
    ip: (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.socket?.remoteAddress,
  });
  res.status(201).json({ success: true, data });
}

export async function getMembers(req: Request, res: Response): Promise<void> {
  const data = await projectInvitationsService.listMembers(req.params.id);
  res.status(200).json({ success: true, data });
}

export async function getInvitations(req: Request, res: Response): Promise<void> {
  const data = await projectInvitationsService.listInvitations(req.params.id);
  res.status(200).json({ success: true, data });
}

export async function cancelInvitation(req: Request & { user?: AuthPayload }, res: Response): Promise<void> {
  const userId = req.user?.id;
  if (!userId) throw new ApiError(401, 'Unauthorized');
  await projectInvitationsService.cancelInvitation(req.params.id, req.params.invitationId!, userId);
  res.status(200).json({ success: true, data: { cancelled: true } });
}

export async function updateMemberDesignation(req: Request, res: Response): Promise<void> {
  const { projectId, memberId } = req.params;
  const { designationId } = req.body;
  const result = await projectInvitationsService.updateMemberDesignation(projectId, memberId, designationId);
  res.status(200).json({ success: true, data: result });
}

export async function removeMember(req: Request, res: Response): Promise<void> {
  const { projectId, memberId } = req.params;
  await projectInvitationsService.removeMember(projectId, memberId);
  res.status(200).json({ success: true, data: { message: 'Member removed' } });
}

export async function getSprintReport(req: Request & { user?: AuthPayload }, res: Response): Promise<void> {
  const userId = req.user?.id;
  if (!userId) throw new ApiError(401, 'Unauthorized');
  const projectId = req.params.id;
  const sprintId = req.params.sprintId;
  const [burndown, velocity, summary, hours] = await Promise.all([
    sprintReportsService.getSprintBurndown(sprintId, projectId, userId),
    sprintReportsService.getSprintVelocity(projectId, 10, userId),
    sprintReportsService.getSprintSummary(sprintId, projectId, userId),
    sprintReportsService.getSprintHoursBurndown(sprintId, projectId),
  ]);
  res.status(200).json({ success: true, data: { burndown, velocity, summary, hours } });
}

export async function getProjectIssueGraph(req: Request & { user?: AuthPayload }, res: Response): Promise<void> {
  const userId = req.user?.id;
  if (!userId) throw new ApiError(401, 'Unauthorized');
  const projectId = req.params.id;
  const q = req.query;
  const depthRaw = q.depth != null ? parseInt(String(q.depth), 10) : undefined;
  const data = await issueGraphService.getProjectIssueGraph(projectId, userId, {
    linkTypes: q.linkTypes != null ? String(q.linkTypes) : undefined,
    centerIssueId: q.centerIssueId != null ? String(q.centerIssueId) : undefined,
    depth: Number.isFinite(depthRaw) ? depthRaw : undefined,
    includeParentEdges: q.includeParentEdges !== 'false',
  });
  res.status(200).json({ success: true, data });
}

export async function getTimesheet(req: Request & { user?: AuthPayload }, res: Response): Promise<void> {
  const projectId = req.params.id;
  if (!projectId) throw new ApiError(400, 'Project ID is required');

  const { startDate, endDate } = req.query as { startDate?: string; endDate?: string };

  const end = endDate ? new Date(endDate) : new Date();
  const start = startDate ? new Date(startDate) : new Date(end);
  if (!startDate) {
    // default to 7-day window ending at `end`
    start.setDate(end.getDate() - 6);
  }

  const data = await workLogsService.getProjectTimesheet(projectId, start, end);
  res.status(200).json({ success: true, data });
}

export const createProjectHandler = [
  validate(projectsValidation.create.shape.body, 'body'),
  asyncHandler(createProject),
];

export const updateProjectHandler = [
  validate(projectsValidation.update.shape.params, 'params'),
  validate(projectsValidation.update.shape.body, 'body'),
  asyncHandler(updateProject),
];

export const saveSettingsTemplateHandler = [
  validate(projectsValidation.saveSettingsTemplate.shape.params, 'params'),
  validate(projectsValidation.saveSettingsTemplate.shape.body, 'body'),
  asyncHandler(saveSettingsTemplate),
];

export const idParamHandler = [
  validate(projectsValidation.idParam.shape.params, 'params'),
];

export const resolvedFieldsHandler = [
  validate(projectsValidation.resolvedFieldsQuery.shape.params, 'params'),
  validate(projectsValidation.resolvedFieldsQuery.shape.query, 'query'),
  asyncHandler(getResolvedCustomFields),
];

export const releaseVersionHandler = [
  validate(projectsValidation.releaseVersion.shape.params, 'params'),
  validate(projectsValidation.releaseVersion.shape.body, 'body'),
  asyncHandler(releaseVersion),
];

export const inviteToProjectHandler = [
  validate(projectsValidation.inviteProject.shape.params, 'params'),
  validate(projectsValidation.inviteProject.shape.body, 'body'),
  asyncHandler(inviteToProject),
];

export const cancelInvitationParamHandler = [
  validate(projectsValidation.cancelInvitationParams.shape.params, 'params'),
  asyncHandler(cancelInvitation),
];

export const timesheetHandler = [
  validate(projectsValidation.timesheetQuery.shape.params, 'params'),
  validate(projectsValidation.timesheetQuery.shape.query, 'query'),
  asyncHandler(getTimesheet),
];

export async function getEstimateApprovals(req: Request & { user?: AuthPayload }, res: Response): Promise<void> {
  const userId = req.user?.id;
  if (!userId) throw new ApiError(401, 'Unauthorized');
  const activeOrg = req.activeOrganizationId;
  if (!activeOrg) throw new ApiError(400, 'Active workspace is required');
  const data = await stageEstimateService.listPendingApprovalsForProject(
    req.params.id,
    userId,
    req.user?.permissions,
    activeOrg
  );
  res.status(200).json({ success: true, data });
}

export const estimateApprovalsHandler = [
  validate(projectsValidation.idParam.shape.params, 'params'),
  asyncHandler(getEstimateApprovals),
];

export const projectRulesDryRunHandler = dryRunHandler;

export const enableEstimateApprovalHandler = [
  validate(projectsValidation.idParam.shape.params, 'params'),
  asyncHandler(enableEstimateApproval),
];

export const sprintReportHandler = [
  validate(projectsValidation.sprintReportParams.shape.params, 'params'),
  asyncHandler(getSprintReport),
];
