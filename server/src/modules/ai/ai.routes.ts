import { Router, type Request } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requireIssuePermission } from '../../middleware/requireIssuePermission';
import { requireProjectPermission, getProjectPermissionsForUser, hasProjectFullAccess } from '../../middleware/requireProjectPermission';
import { requirePermission } from '../../middleware/requirePermission';
import { requireModuleEnabled } from '../../middleware/requireModuleEnabled';
import { requireTaskflowUser } from '../../middleware/requireTaskflowUser';
import { asyncHandler } from '../../utils/asyncHandler';
import { ApiError } from '../../utils/ApiError';
import { PROJECT_PERMISSIONS, TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { Issue } from '../issues/issue.model';
import { Sprint } from '../sprints/sprint.model';
import { rateLimit, aiActor } from './ai.guards';
import { meetingRoutes } from './meetings/meetings.routes';
import { askRoutes } from './ask/ask.routes';
import * as admin from './layer/ai.admin';
import { aiStatus, recordOutcome } from './layer/ai.layer';
import { AI_OUTCOMES } from './layer/ai.models';
import { draftIssue, findSimilarIssues, sprintRetro, suggestTicketReply, summarizeIssue } from './ai.service';

type AuthedRequest = Request & { user?: { id: string; permissions?: string[] }; activeOrganizationId?: string };

const router = Router();
router.use(authMiddleware, requireTaskflowUser);

router.get('/status', asyncHandler(async (req, res) => void res.json({ success: true, data: await aiStatus(aiActor(req)) })));

// Core → AI (AUT-111)
const manage = requirePermission(TASK_FLOW_PERMISSIONS.TASKFLOW.AI.MANAGE);
router.get('/settings', manage, asyncHandler(async (req, res) => void res.json({ success: true, data: await admin.getSettings(aiActor(req).orgId) })));
router.put('/settings', manage, asyncHandler(async (req, res) => void res.json({ success: true, data: await admin.saveSettings(aiActor(req), req.body ?? {}) })));
router.get('/usage', manage, asyncHandler(async (req, res) => void res.json({ success: true, data: await admin.getUsage(aiActor(req).orgId) })));
router.get('/activity', manage, asyncHandler(async (req, res) => void res.json({ success: true, data: await admin.listActivity(aiActor(req), req.query) })));
router.get('/activity/:id', manage, asyncHandler(async (req, res) => void res.json({ success: true, data: await admin.readBody(aiActor(req), req.params.id) })));
/** What the person did with their own suggestion. */
router.post('/activity/:id/outcome', asyncHandler(async (req, res) => {
  const outcome = AI_OUTCOMES.find((o) => o === req.body?.outcome);
  if (!outcome) throw new ApiError(400, `outcome must be one of ${AI_OUTCOMES.join(', ')}`);
  await recordOutcome(aiActor(req), req.params.id, outcome);
  res.json({ success: true });
}));

router.use('/ask', askRoutes);
router.use('/meetings', meetingRoutes);

const pm = requireModuleEnabled('pm');
const issueRead = requireIssuePermission(PROJECT_PERMISSIONS.ISSUE.ISSUE.READ, 'id');

router.post(
  '/issues/:id/summary',
  pm,
  issueRead,
  rateLimit,
  asyncHandler(async (req: AuthedRequest, res) => {
    res.json({ success: true, data: await summarizeIssue(aiActor(req), req.params.id) });
  })
);

router.get(
  '/issues/:id/similar',
  pm,
  issueRead,
  asyncHandler(async (req: AuthedRequest, res) => {
    const issue = await Issue.findById(req.params.id).select('project title description').lean();
    if (!issue) throw new ApiError(404, 'Issue not found');
    const data = await findSimilarIssues(String(issue.project), `${issue.title} ${issue.description ?? ''}`, req.params.id);
    res.json({ success: true, data });
  })
);

/** Duplicate check while typing a new issue (no AI call — keyword overlap). */
router.post(
  '/issues/similar',
  pm,
  requireProjectPermission(PROJECT_PERMISSIONS.ISSUE.ISSUE.READ, { body: 'projectId' }),
  asyncHandler(async (req: AuthedRequest, res) => {
    const { projectId, text } = (req.body ?? {}) as { projectId?: string; text?: string };
    res.json({ success: true, data: await findSimilarIssues(String(projectId), String(text ?? '')) });
  })
);

router.post(
  '/issues/draft',
  pm,
  requireProjectPermission(PROJECT_PERMISSIONS.ISSUE.ISSUE.CREATE, { body: 'projectId' }),
  rateLimit,
  asyncHandler(async (req: AuthedRequest, res) => {
    const { projectId, text } = (req.body ?? {}) as { projectId?: string; text?: string };
    if (!text?.trim()) throw new ApiError(400, 'Describe the issue first');
    res.json({ success: true, data: await draftIssue(aiActor(req), String(projectId), text) });
  })
);

router.post(
  '/sprints/:id/retro',
  pm,
  rateLimit,
  asyncHandler(async (req: AuthedRequest, res) => {
    const sprint = await Sprint.findById(req.params.id).select('project').lean();
    if (!sprint) throw new ApiError(404, 'Sprint not found');
    const user = req.user!;
    const perms = user.permissions ?? [];
    if (!hasProjectFullAccess(perms)) {
      const projectPerms = await getProjectPermissionsForUser(String(sprint.project), user.id, perms, req.activeOrganizationId);
      if (!projectPerms.includes(PROJECT_PERMISSIONS.SPRINT.SPRINT.READ)) {
        throw new ApiError(403, 'Insufficient permissions for this project');
      }
    }
    res.json({ success: true, data: await sprintRetro(aiActor(req), req.params.id) });
  })
);

router.post(
  '/tickets/:id/suggest-reply',
  requireModuleEnabled('service'),
  requirePermission(TASK_FLOW_PERMISSIONS.TASKFLOW.SERVICE.TICKET.UPDATE),
  rateLimit,
  asyncHandler(async (req: AuthedRequest, res) => {
    res.json({ success: true, data: await suggestTicketReply(aiActor(req), req.params.id) });
  })
);

export const aiRoutes = router;
