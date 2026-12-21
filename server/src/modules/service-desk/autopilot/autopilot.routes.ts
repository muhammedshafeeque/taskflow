import { Router, type Request } from 'express';
import { requirePermission } from '../../../middleware/requirePermission';
import { TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';
import { userHasPermission } from '../../../shared/constants/legacyPermissionMap';
import { asyncHandler } from '../../../utils/asyncHandler';
import { aiActor, rateLimit } from '../../ai/ai.guards';
import { usable } from '../../ai/layer/ai.layer';
import { SupportAnswer } from './autopilot.models';
import { dismissDraft, draftArticle, draftOf, publishDraft, waitingDrafts } from './learn.service';
import { autopilotMetrics } from './metrics.service';
import { decide, triageOf, triageTicket } from './triage.service';
import { ServiceTicket } from '../models/serviceTicket.model';

/** Mounted in the service desk, after sign-in. */
const T = TASK_FLOW_PERMISSIONS.TASKFLOW.SERVICE;
const router = Router();
const org = (req: Request) => aiActor(req).orgId;
const writesArticles = (req: Request) => userHasPermission(req.user?.permissions ?? [], T.KB.CREATE);

/** Everything the ticket screen shows about the autopilot. */
async function viewOf(req: Request) {
  const { orgId } = aiActor(req);
  const id = req.params.id;
  const [triage, article, ticket] = await Promise.all([
    triageOf(orgId, id),
    writesArticles(req) ? draftOf(orgId, id) : null,
    ServiceTicket.findOne({ _id: id, taskflowOrganizationId: orgId }).select('customerRequestId').lean(),
  ]);
  const seen = ticket?.customerRequestId ? await SupportAnswer.findOne({ requestId: ticket.customerRequestId, taskflowOrganizationId: orgId }).select('answer sources').lean() : null;
  return { triage, article, canWriteArticles: writesArticles(req), seenAnswer: seen ? { answer: seen.answer, sources: seen.sources } : null };
}

router.param('id', (_req, res, next, id) => {
  if (/^[a-f0-9]{24}$/i.test(id)) next();
  else res.status(404).json({ success: false, message: 'Not found' });
});

router.get('/autopilot/metrics', requirePermission(T.TICKET.LIST), asyncHandler(async (req, res) => void res.json({ success: true, data: await autopilotMetrics(org(req), Number(req.query.days)) })));
/** Which parts are turned on in Core, AI. */
router.get('/autopilot/switches', requirePermission(T.TICKET.LIST), asyncHandler(async (req, res) => {
  const caller = { orgId: org(req), service: 'settings' };
  const [answer, triage, article] = await Promise.all([usable(caller, 'support_answer'), usable(caller, 'support_triage'), usable(caller, 'kb_draft')]);
  res.json({ success: true, data: { answer, triage, article } });
}));

router.get('/tickets/:id/autopilot', requirePermission(T.TICKET.READ), asyncHandler(async (req, res) => void res.json({ success: true, data: await viewOf(req) })));
router.post('/tickets/:id/triage', requirePermission(T.TICKET.UPDATE), rateLimit, asyncHandler(async (req, res) => {
  await triageTicket(org(req), req.params.id, aiActor(req));
  res.json({ success: true, data: await viewOf(req) });
}));
router.post('/tickets/:id/triage/decide', requirePermission(T.TICKET.UPDATE), asyncHandler(async (req, res) => {
  await decide(org(req), req.params.id, req.body ?? {}, { id: req.user!.id, name: (req.user as { name?: string }).name });
  res.json({ success: true, data: await viewOf(req) });
}));

router.post('/tickets/:id/article-draft', requirePermission(T.TICKET.READ), requirePermission(T.KB.CREATE), rateLimit, asyncHandler(async (req, res) => {
  await draftArticle(org(req), req.params.id, aiActor(req));
  res.json({ success: true, data: await viewOf(req) });
}));
router.get('/article-drafts', requirePermission(T.KB.CREATE), asyncHandler(async (req, res) => void res.json({ success: true, data: await waitingDrafts(org(req)) })));
router.post('/article-drafts/:id/publish', requirePermission(T.KB.CREATE), asyncHandler(async (req, res) => void res.json({ success: true, data: await publishDraft(org(req), req.params.id, req.body ?? {}, req.user!.id) })));
router.post('/article-drafts/:id/dismiss', requirePermission(T.KB.CREATE), asyncHandler(async (req, res) => void res.json({ success: true, data: await dismissDraft(org(req), req.params.id) })));

export const autopilotRoutes = router;
