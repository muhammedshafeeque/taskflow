import { Router, type Request } from 'express';
import { asyncHandler } from '../../utils/asyncHandler';
import { acceptDraft, searchIssues, setGithubName, weekDraft, type Person } from './timesheetDraft.service';

type R = Request & { activeOrganizationId?: string; user?: { id: string; permissions?: string[] } };
/** Always the signed-in person's own week: nobody else's draft can be opened. */
const me = (req: R): Person => ({ id: req.user!.id, permissions: req.user!.permissions, orgId: req.activeOrganizationId });

export const timesheetDraftRouter = Router();
timesheetDraftRouter.get('/', asyncHandler(async (req: R, res) => void res.json({ success: true, data: await weekDraft(me(req), req.query.week) })));
timesheetDraftRouter.get('/issues', asyncHandler(async (req: R, res) => void res.json({ success: true, data: await searchIssues(me(req), req.query.q, req.query.projectId) })));
timesheetDraftRouter.put('/github-name', asyncHandler(async (req: R, res) => void res.json({ success: true, data: await setGithubName(me(req), req.body?.githubName) })));
timesheetDraftRouter.post('/accept', asyncHandler(async (req: R, res) => void res.json({ success: true, data: await acceptDraft(me(req), req.body ?? {}) })));
