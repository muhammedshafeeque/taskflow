import { Router } from 'express';
import * as designationTemplates from './designationTemplates.service';
import { Project } from './project.model';
import { ProjectDesignation } from './projectDesignation.model';
import { User } from '../auth/user.model';
import { ApiError } from '../../utils/ApiError';
import { governanceRouter } from './projectGovernance';
import { releaseNotesRouter } from './releaseNotes/releaseNotes.routes';
import { issueTrashRouter } from '../issues/trash/issueTrash.routes';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requirePermission } from '../../middleware/requirePermission';
import { requireTaskflowUser } from '../../middleware/requireTaskflowUser';
import { requireProjectPermission } from '../../middleware/requireProjectPermission';
import {
  createProjectHandler,
  getProjects,
  getProjectById,
  getMyPermissions,
  updateProjectHandler,
  deleteProject,
  archiveProject,
  restoreProject,
  idParamHandler,
  saveSettingsTemplateHandler,
  releaseVersionHandler,
  inviteToProjectHandler,
  getMembers,
  getInvitations,
  cancelInvitationParamHandler,
  timesheetHandler,
  sprintReportHandler,
  getProjectIssueGraph,
  resolvedFieldsHandler,
  estimateApprovalsHandler,
  projectRulesDryRunHandler,
  enableEstimateApprovalHandler,
  updateMemberDesignation,
  removeMember,
} from './projects.controller';
import {
  getProjectTimeline,
  snapshotProjectBaseline,
} from '../timeline/timeline.controller';
import { importsRoutes } from '../imports/imports.routes';
import { adoIntegrationRoutes } from '../integrations/ado/adoIntegration.routes';
import { asyncHandler } from '../../utils/asyncHandler';
import { milestonesRoutes } from '../milestones/milestones.routes';
import { changeRequestsRouter, requirementsRouter } from '../requirements/requirements.routes';
import { roadmapsRoutes } from '../roadmaps/roadmaps.routes';
import { testCasesRoutes } from '../testCases/testCases.routes';
import { testPlansRoutes } from '../testPlans/testPlans.routes';
import { traceabilityRoutes } from '../traceability/traceability.routes';
import * as projectDesignationController from './projectDesignation.controller';
import { PROJECT_PERMISSIONS, TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';
import { validate } from '../../middleware/validate';
import { z } from 'zod';
import * as projectPlan from './projectPlan.service';
import { getFlowReport } from '../reports/flowReports.service';
import * as issueTemplates from '../issues/templates/issueTemplates.service';
import * as recurring from '../issues/recurring/recurringIssues.service';
import { applyReschedule, previewReschedule } from '../timeline/reschedule.service';
import { rulesForProject, saveProjectHealthRules, workspaceProjectRules, type ProjectHealthRules } from '../dashboard/healthRules';

const router = Router();

router.use(authMiddleware);
router.use(requireTaskflowUser);

router.get('/', asyncHandler(getProjects));
router.post('/', requirePermission(TASK_FLOW_PERMISSIONS.PROJECT.PROJECT.CREATE), createProjectHandler);
// Project phases for the whole workspace (AUT-126).
router.get('/phases', asyncHandler(async (req, res) => {
  if (!req.activeOrganizationId) throw new ApiError(400, 'Active workspace is required');
  res.json({ success: true, data: await projectPlan.getPhases(req.activeOrganizationId) });
}));
router.put(
  '/phases',
  requirePermission(TASK_FLOW_PERMISSIONS.PROJECT.PROJECT.UPDATE),
  validate(z.object({ phases: z.array(z.string().max(40)).max(20) }), 'body'),
  asyncHandler(async (req, res) => {
    if (!req.activeOrganizationId) throw new ApiError(400, 'Active workspace is required');
    res.json({ success: true, data: await projectPlan.setPhases(req.activeOrganizationId, req.body.phases) });
  })
);
router.get('/:id/my-permissions', ...idParamHandler, asyncHandler(getMyPermissions));
router.get('/:id/members', ...idParamHandler, requireProjectPermission(PROJECT_PERMISSIONS.ISSUE.ISSUE.READ), asyncHandler(getMembers));
router.get('/:id/invitations', ...idParamHandler, requireProjectPermission(PROJECT_PERMISSIONS.MEMBER.INVITATIONS_MANAGE), asyncHandler(getInvitations));
router.post('/:id/invite', ...idParamHandler, requireProjectPermission(PROJECT_PERMISSIONS.MEMBER.INVITATIONS_MANAGE), inviteToProjectHandler);
router.delete('/:id/invitations/:invitationId', requireProjectPermission(PROJECT_PERMISSIONS.MEMBER.INVITATIONS_MANAGE), ...cancelInvitationParamHandler);
router.post(
  '/:id/save-settings-template',
  ...idParamHandler,
  requireProjectPermission(PROJECT_PERMISSIONS.SETTING.PROJECT_SETTING.UPDATE),
  ...saveSettingsTemplateHandler
);
router.get('/:id', ...idParamHandler, asyncHandler(getProjectById));
router.get('/:id/resolved-fields', ...idParamHandler, requireProjectPermission(PROJECT_PERMISSIONS.ISSUE.ISSUE.READ), ...resolvedFieldsHandler);
router.get('/:id/estimate-approvals', ...idParamHandler, requireProjectPermission(PROJECT_PERMISSIONS.ISSUE.ESTIMATE.VIEW), ...estimateApprovalsHandler);
router.post('/:id/rules/dry-run', ...idParamHandler, requireProjectPermission(PROJECT_PERMISSIONS.ISSUE.RULE.MANAGE), ...projectRulesDryRunHandler);
router.post('/:id/enable-estimate-approval', ...idParamHandler, requireProjectPermission(PROJECT_PERMISSIONS.SETTING.PROJECT_SETTING.UPDATE), ...enableEstimateApprovalHandler);
router.patch('/:id', ...idParamHandler, requireProjectPermission(PROJECT_PERMISSIONS.SETTING.PROJECT_SETTING.UPDATE), ...updateProjectHandler);
/** The health rules this project uses: the workspace's, and what the project set itself (AUT-243). */
router.get('/:id/health-rules', ...idParamHandler, requireProjectPermission(PROJECT_PERMISSIONS.ISSUE.ISSUE.READ), asyncHandler(async (req, res) => {
  const project = await Project.findById(req.params.id).select('healthRules taskflowOrganizationId').lean();
  if (!project) throw new ApiError(404, 'Project not found');
  const workspace = await workspaceProjectRules(project.taskflowOrganizationId);
  const own = (project as { healthRules?: Partial<ProjectHealthRules> }).healthRules ?? {};
  res.json({ success: true, data: { workspace, own, effective: rulesForProject(workspace, { healthRules: own }) } });
}));
router.put('/:id/health-rules', ...idParamHandler, requireProjectPermission(PROJECT_PERMISSIONS.SETTING.PROJECT_SETTING.UPDATE), asyncHandler(async (req, res) => {
  const userId = (req as typeof req & { user?: { id?: string } }).user?.id ?? '';
  res.json({ success: true, data: await saveProjectHealthRules(req.params.id, userId, (req.body ?? {}) as Record<string, unknown>) });
}));
// Releasing changes the version's issues and notifies people: project members with the release right only (AUT-219).
router.post('/:id/versions/release', ...idParamHandler, requireProjectPermission(PROJECT_PERMISSIONS.VERSION.VERSION.RELEASE), releaseVersionHandler);
// Schedule and budget (AUT-126). Labour cost only for people who may see cost.
function seesCost(req: { user?: { permissions?: string[] } }): boolean {
  const perms = req.user?.permissions ?? [];
  return (
    userHasPermission(perms, TASK_FLOW_PERMISSIONS.TASKFLOW.PLATFORM.PROFITABILITY.READ) ||
    userHasPermission(perms, TASK_FLOW_PERMISSIONS.TASKFLOW.COST_REPORT.VIEW)
  );
}
router.get('/:id/plan', ...idParamHandler, requireProjectPermission(PROJECT_PERMISSIONS.ISSUE.ISSUE.READ), asyncHandler(async (req, res) => {
  if (!req.activeOrganizationId) throw new ApiError(400, 'Active workspace is required');
  const includeCost = seesCost(req);
  res.json({ success: true, data: await projectPlan.getPlan(req.params.id, req.activeOrganizationId, { includeCost }) });
}));
const dateOrNull = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD').nullable().optional();
router.patch(
  '/:id/plan',
  ...idParamHandler,
  requireProjectPermission(PROJECT_PERMISSIONS.SETTING.PROJECT_SETTING.UPDATE),
  validate(
    z.object({
      startDate: dateOrNull,
      targetEndDate: dateOrNull,
      phase: z.string().max(40).nullable().optional(),
      budgetHours: z.number().min(0).max(10_000_000).nullable().optional(),
      budgetAmount: z.number().min(0).max(1e13).nullable().optional(),
      budgetCurrency: z.string().trim().regex(/^[A-Za-z]{3}$/, 'Use a 3-letter currency code').nullable().optional(),
      reason: z.string().max(500).optional(),
    }),
    'body'
  ),
  asyncHandler(async (req, res) => {
    if (!req.activeOrganizationId) throw new ApiError(400, 'Active workspace is required');
    const actorId = (req as { user?: { id?: string } }).user?.id;
    if (!actorId) throw new ApiError(401, 'Unauthorized');
    const ip = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.socket?.remoteAddress;
    const result = await projectPlan.updatePlan(req.params.id, req.activeOrganizationId, req.body, actorId, ip);
    res.json({ success: true, data: { ...result, plan: await projectPlan.getPlan(req.params.id, req.activeOrganizationId, { includeCost: seesCost(req) }) } });
  })
);
router.get('/:id/timesheet', ...idParamHandler, requireProjectPermission(PROJECT_PERMISSIONS.ISSUE.ISSUE.READ), ...timesheetHandler);

// Member and Designation management
router.patch('/:projectId/members/:memberId', requireProjectPermission(PROJECT_PERMISSIONS.SETTING.PROJECT_SETTING.UPDATE), asyncHandler(updateMemberDesignation));
router.delete('/:projectId/members/:memberId', requireProjectPermission(PROJECT_PERMISSIONS.SETTING.PROJECT_SETTING.UPDATE), asyncHandler(removeMember));

router.get('/:projectId/designations', requireProjectPermission(PROJECT_PERMISSIONS.SETTING.PROJECT_SETTING.READ), ...projectDesignationController.listDesignationsHandler);
// Company designation templates for this project: what is offered, copying some in, and a suggestion for an invite.
router.get('/:projectId/designations/templates', requireProjectPermission(PROJECT_PERMISSIONS.SETTING.PROJECT_SETTING.UPDATE), asyncHandler(async (req, res) => {
  const project = await Project.findById(req.params.projectId).select('taskflowOrganizationId').lean();
  const have = await ProjectDesignation.find({ projectId: req.params.projectId }).select('code templateId').lean();
  const templates = await designationTemplates.listTemplates(project?.taskflowOrganizationId ? String(project.taskflowOrganizationId) : null, true);
  res.json({ success: true, data: templates.map((t) => ({ ...t, inProject: have.some((d) => d.code === t.code || String(d.templateId) === String(t._id)) })) });
}));
router.post('/:projectId/designations/from-templates', requireProjectPermission(PROJECT_PERMISSIONS.SETTING.PROJECT_SETTING.UPDATE), asyncHandler(async (req, res) => {
  const ids = Array.isArray(req.body?.templateIds) ? req.body.templateIds.map(String) : [];
  if (!ids.length) throw new ApiError(400, 'Choose at least one template');
  res.json({ success: true, data: await designationTemplates.addTemplatesToProject(req.params.projectId, ids) });
}));
router.get('/:projectId/designations/suggest', requireProjectPermission(PROJECT_PERMISSIONS.MEMBER.INVITATIONS_MANAGE), asyncHandler(async (req, res) => {
  let userId = String(req.query.userId ?? '');
  if (!userId && req.query.email) {
    const u = await User.findOne({ email: String(req.query.email).toLowerCase().trim() }).select('_id').lean();
    userId = u ? String(u._id) : '';
  }
  res.json({ success: true, data: userId ? await designationTemplates.suggestDesignation(req.params.projectId, userId) : null });
}));
router.post('/:projectId/designations', requireProjectPermission(PROJECT_PERMISSIONS.SETTING.PROJECT_SETTING.UPDATE), ...projectDesignationController.createDesignationHandler);
router.patch('/:projectId/designations/:id', requireProjectPermission(PROJECT_PERMISSIONS.SETTING.PROJECT_SETTING.UPDATE), ...projectDesignationController.updateDesignationHandler);
router.delete('/:projectId/designations/:id', requireProjectPermission(PROJECT_PERMISSIONS.SETTING.PROJECT_SETTING.UPDATE), ...projectDesignationController.deleteDesignationHandler);

router.use('/:id/milestones', idParamHandler[0], milestonesRoutes);
router.use('/:id/governance', idParamHandler[0], governanceRouter);
router.use('/:id/release-notes', idParamHandler[0], releaseNotesRouter);
router.use('/:id/trash', idParamHandler[0], issueTrashRouter);
router.use('/:id/requirements', idParamHandler[0], requirementsRouter);
router.use('/:id/change-requests', idParamHandler[0], changeRequestsRouter);
router.use('/:id/roadmaps', idParamHandler[0], roadmapsRoutes);
router.use('/:id/test-cases', idParamHandler[0], testCasesRoutes);
router.use('/:id/test-plans', idParamHandler[0], testPlansRoutes);
router.use('/:id/traceability', idParamHandler[0], traceabilityRoutes);
router.get('/:id/sprints/:sprintId/report', requireProjectPermission(PROJECT_PERMISSIONS.SPRINT.SPRINT.READ), ...sprintReportHandler);
router.get('/:id/link-graph', ...idParamHandler, requireProjectPermission(PROJECT_PERMISSIONS.ISSUE.ISSUE.READ), asyncHandler(getProjectIssueGraph));
router.get('/:id/timeline', ...idParamHandler, requireProjectPermission(PROJECT_PERMISSIONS.ISSUE.ISSUE.READ), asyncHandler(getProjectTimeline));
// Kanban flow reports (AUT-128): cumulative flow, cycle and lead time, throughput, ageing WIP.
const listParam = (v: unknown) =>
  (Array.isArray(v) ? v : v == null ? [] : [v]).flatMap((x) => String(x).split(',')).map((x) => x.trim()).filter(Boolean);
router.get('/:id/flow-report', ...idParamHandler, requireProjectPermission(PROJECT_PERMISSIONS.ISSUE.ISSUE.READ), asyncHandler(async (req, res) => {
  const q = req.query;
  const data = await getFlowReport(req.params.id, {
    from: q.from ? String(q.from) : undefined,
    to: q.to ? String(q.to) : undefined,
    board: q.board ? String(q.board) : undefined,
    type: listParam(q.type),
    label: listParam(q.label),
    assignee: listParam(q.assignee),
  });
  res.json({ success: true, data });
}));
// Issue templates per type (AUT-129): everyone on the project can use them; settings permission to change them.
const templateBody = z.object({
  name: z.string().min(1).max(120).optional(),
  issueType: z.string().max(80).nullable().optional(),
  isDefault: z.boolean().optional(),
  title: z.string().max(300).nullable().optional(),
  description: z.string().max(50_000).optional(),
  checklist: z.array(z.string().max(500)).max(100).optional(),
  labels: z.array(z.string().max(80)).max(30).optional(),
  priority: z.string().max(80).nullable().optional(),
  storyPoints: z.number().min(0).nullable().optional(),
  timeEstimateMinutes: z.number().int().min(0).nullable().optional(),
  customFieldValues: z.record(z.unknown()).optional(),
});
const userId = (req: unknown) => (req as { user?: { id?: string } }).user?.id ?? '';
router.get('/:id/issue-templates', ...idParamHandler, requireProjectPermission(PROJECT_PERMISSIONS.ISSUE.ISSUE.READ), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await issueTemplates.listTemplates(req.params.id) });
}));
router.post('/:id/issue-templates', ...idParamHandler, requireProjectPermission(PROJECT_PERMISSIONS.SETTING.PROJECT_SETTING.UPDATE), validate(templateBody, 'body'), asyncHandler(async (req, res) => {
  res.status(201).json({ success: true, data: await issueTemplates.createTemplate(req.params.id, req.body, userId(req)) });
}));
router.patch('/:id/issue-templates/:templateId', requireProjectPermission(PROJECT_PERMISSIONS.SETTING.PROJECT_SETTING.UPDATE), validate(templateBody, 'body'), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await issueTemplates.updateTemplate(req.params.id, req.params.templateId, req.body) });
}));
router.delete('/:id/issue-templates/:templateId', requireProjectPermission(PROJECT_PERMISSIONS.SETTING.PROJECT_SETTING.UPDATE), asyncHandler(async (req, res) => {
  await issueTemplates.deleteTemplate(req.params.id, req.params.templateId);
  res.json({ success: true, data: { deleted: true } });
}));

// Recurring issues (AUT-129): people who can create issues set them up, pause, resume and stop them.
const recurringBody = z.object({
  fields: z
    .object({
      title: z.string().min(1).max(300),
      description: z.string().max(50_000).optional(),
      type: z.string().max(80).optional(),
      priority: z.string().max(80).optional(),
      assignee: z.string().nullable().optional(),
      labels: z.array(z.string().max(80)).max(30).optional(),
      checklist: z.array(z.string().max(500)).max(100).optional(),
      storyPoints: z.number().min(0).nullable().optional(),
      timeEstimateMinutes: z.number().int().min(0).nullable().optional(),
      customFieldValues: z.record(z.unknown()).optional(),
      parent: z.string().nullable().optional(),
      template: z.string().max(120).nullable().optional(),
    })
    .optional(),
  dueOffsetDays: z.number().int().min(0).max(365).nullable().optional(),
  rule: z
    .object({
      frequency: z.enum(['daily', 'weekly', 'monthly', 'cron']),
      interval: z.number().int().min(1).max(365).optional(),
      weekdays: z.array(z.number().int().min(0).max(6)).max(7).optional(),
      monthDay: z.number().int().min(1).max(31).optional(),
      time: z.string().optional(),
      cron: z.string().max(120).optional(),
      timeZone: z.string().max(80).optional(),
    })
    .optional(),
  startDate: z.string().optional(),
  endDate: z.string().nullable().optional(),
});
const createIssuePerm = requireProjectPermission(PROJECT_PERMISSIONS.ISSUE.ISSUE.CREATE);
router.get('/:id/recurring-issues', ...idParamHandler, requireProjectPermission(PROJECT_PERMISSIONS.ISSUE.ISSUE.READ), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await recurring.listSeries(req.params.id) });
}));
router.post('/:id/recurring-issues', ...idParamHandler, createIssuePerm, validate(recurringBody, 'body'), asyncHandler(async (req, res) => {
  if (!req.body.fields) throw new ApiError(400, 'Give the issue a title');
  res.status(201).json({ success: true, data: await recurring.createSeries(req.params.id, req.body, userId(req)) });
}));
router.patch('/:id/recurring-issues/:seriesId', createIssuePerm, validate(recurringBody, 'body'), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await recurring.updateSeries(req.params.id, req.params.seriesId, req.body, userId(req)) });
}));
router.post('/:id/recurring-issues/:seriesId/:action(pause|resume|stop)', createIssuePerm, asyncHandler(async (req, res) => {
  const note = typeof req.body?.note === 'string' ? req.body.note : undefined;
  res.json({ success: true, data: await recurring.setSeriesState(req.params.id, req.params.seriesId, req.params.action as 'pause' | 'resume' | 'stop', userId(req), note) });
}));
// Dependency-aware rescheduling (AUT-130): see what a date change does to dependents, then save it with or without them.
const rescheduleBody = z.object({
  issueId: z.string().min(1),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  shiftDependents: z.boolean().optional(),
});
router.post('/:id/timeline/reschedule-preview', ...idParamHandler, requireProjectPermission(PROJECT_PERMISSIONS.ISSUE.ISSUE.READ), validate(rescheduleBody, 'body'), asyncHandler(async (req, res) => {
  const { issueId, startDate, dueDate } = req.body;
  res.json({ success: true, data: await previewReschedule(req.params.id, issueId, { startDate, dueDate }) });
}));
router.post('/:id/timeline/reschedule', ...idParamHandler, requireProjectPermission(PROJECT_PERMISSIONS.ISSUE.ISSUE.UPDATE), validate(rescheduleBody, 'body'), asyncHandler(async (req, res) => {
  const { issueId, startDate, dueDate, shiftDependents } = req.body;
  if (startDate && dueDate && dueDate < startDate) throw new ApiError(400, 'The due date can’t be before the start date');
  res.json({ success: true, data: await applyReschedule(req.params.id, issueId, { startDate, dueDate }, Boolean(shiftDependents), userId(req)) });
}));
router.post('/:id/timeline/baseline', ...idParamHandler, requireProjectPermission(PROJECT_PERMISSIONS.ISSUE.ISSUE.UPDATE), asyncHandler(snapshotProjectBaseline));
router.use('/:id/imports', idParamHandler[0], importsRoutes);
router.use(
  '/:id/ado-integration',
  idParamHandler[0],
  requireProjectPermission(PROJECT_PERMISSIONS.SETTING.PROJECT_SETTING.UPDATE),
  adoIntegrationRoutes
);
// Archive / restore (AUT-122): project settings permission; restore and delete work on an archived project.
router.post('/:id/archive', ...idParamHandler, requireProjectPermission(PROJECT_PERMISSIONS.SETTING.PROJECT_SETTING.UPDATE), asyncHandler(archiveProject));
router.post('/:id/restore', ...idParamHandler, requireProjectPermission(PROJECT_PERMISSIONS.SETTING.PROJECT_SETTING.UPDATE, undefined, { allowArchived: true }), asyncHandler(restoreProject));
router.delete('/:id', ...idParamHandler, requireProjectPermission(PROJECT_PERMISSIONS.SCOPE.DELETE, undefined, { allowArchived: true }), asyncHandler(deleteProject));

export const projectsRoutes = router;
