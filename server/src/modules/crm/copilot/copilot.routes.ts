import { Router, type Request } from 'express';
import { requireAnyPermission, requirePermission } from '../../../middleware/requirePermission';
import { asyncHandler } from '../../../utils/asyncHandler';
import { ApiError } from '../../../utils/ApiError';
import { TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';
import { aiActor, rateLimit } from '../../ai/ai.guards';
import { assertDealInReach, assertLeadInReach, crmReachFor } from '../crmScope';
import { copilotStats, dealCopilot, draftFollowUpEmail, draftProposal, notesToUpdates, proposalToQuote, takeAction } from './copilot.service';
import { explainLead, retrainLeadScores, scoreStatus } from './leadScore.service';

type Req = Request & { activeOrganizationId?: string; user?: { id: string; permissions?: string[] } };
const P = TASK_FLOW_PERMISSIONS.TASKFLOW.CRM;
const ok = (res: { json: (b: unknown) => void }, data: unknown) => res.json({ success: true, data });
const text = (v: unknown) => (typeof v === 'string' ? v : '');

/** Sales copilot (AUT-114). Every lead and deal answers 404 outside the person's CRM reach (AUT-29). */
export const copilotRouter = Router();
const r = copilotRouter;

const leadInReach = asyncHandler(async (req: Req, _res, next) => {
  await assertLeadInReach(req.activeOrganizationId, await crmReachFor(req), req.params.id);
  next();
});
const dealInReach = asyncHandler(async (req: Req, _res, next) => {
  await assertDealInReach(req.activeOrganizationId, await crmReachFor(req), req.params.id);
  next();
});
const dealRead = requireAnyPermission([P.DEAL.READ, P.DEAL.LIST]);

// Learned lead score: the score of one lead and why; how well it has matched; retrain now.
r.get('/leads/:id/score', requireAnyPermission([P.LEAD.READ, P.LEAD.LIST]), leadInReach, asyncHandler(async (req: Req, res) => ok(res, await explainLead(req.activeOrganizationId, req.params.id))));
r.get('/copilot/status', requireAnyPermission([P.REPORT.READ, P.SETTINGS.MANAGE]), asyncHandler(async (req: Req, res) => {
  ok(res, { score: await scoreStatus(req.activeOrganizationId), actions: await copilotStats(req.activeOrganizationId) });
}));
r.post('/copilot/retrain', requirePermission(P.SETTINGS.MANAGE), asyncHandler(async (req: Req, res) => {
  if (!req.activeOrganizationId) throw new ApiError(400, 'Choose a workspace first');
  ok(res, await retrainLeadScores(req.activeOrganizationId));
}));

// Deal risks and next best actions.
r.get('/deals/:id/copilot', dealRead, dealInReach, asyncHandler(async (req: Req, res) => ok(res, await dealCopilot(req.activeOrganizationId, req.params.id))));
r.post('/deals/:id/copilot/actions/:key', requirePermission(P.ACTIVITY.CREATE), dealRead, dealInReach, asyncHandler(async (req: Req, res) => {
  ok(res, await takeAction(req.activeOrganizationId, req.params.id, req.params.key, req.user!.id));
}));

// Writing help.
// Writing help is for the people who work the deal, so it needs the right to change it (or to quote).
r.post('/deals/:id/copilot/email', requirePermission(P.DEAL.UPDATE), dealInReach, rateLimit, asyncHandler(async (req: Req, res) => ok(res, await draftFollowUpEmail(aiActor(req), req.params.id, text(req.body?.purpose)))));
r.post('/deals/:id/copilot/notes', requirePermission(P.DEAL.UPDATE), dealInReach, rateLimit, asyncHandler(async (req: Req, res) => ok(res, await notesToUpdates(aiActor(req), req.params.id, text(req.body?.notes)))));
r.post('/deals/:id/copilot/proposal', requireAnyPermission([P.QUOTE.CREATE]), dealRead, dealInReach, rateLimit, asyncHandler(async (req: Req, res) => ok(res, await draftProposal(aiActor(req), req.params.id, text(req.body?.notes)))));
r.post('/deals/:id/copilot/proposal/quote', requirePermission(P.QUOTE.CREATE), dealInReach, asyncHandler(async (req: Req, res) => {
  res.status(201).json({ success: true, data: await proposalToQuote(req.activeOrganizationId, req.params.id, req.body ?? {}, req.user!.id) });
}));
