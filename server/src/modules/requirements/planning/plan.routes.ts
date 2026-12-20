import { Router, type Request } from 'express';
import { requireProjectPermission } from '../../../middleware/requireProjectPermission';
import { PROJECT_PERMISSIONS } from '../../../shared/constants/permissions';
import { ApiError } from '../../../utils/ApiError';
import { asyncHandler } from '../../../utils/asyncHandler';
import { rateLimit } from '../../ai/ai.guards';
import * as svc from './plan.service';

/** Mounted at /projects/:id/requirements/:reqId/plan (AUT-113). A plan belongs to who asked for it. */
export const planRouter = Router({ mergeParams: true });
planRouter.use(requireProjectPermission(PROJECT_PERMISSIONS.REQUIREMENT.REQUIREMENT.MANAGE));

type R = Request & { params: Record<string, string> };
function planner(req: Request): svc.Planner {
  if (!req.activeOrganizationId) throw new ApiError(400, 'Choose a workspace first');
  return { id: req.user!.id, permissions: req.user!.permissions ?? [], orgId: req.activeOrganizationId, authorization: String(req.headers.authorization) };
}
const on = (work: (w: svc.Planner, projectId: string, reqId: string, req: R) => Promise<unknown>) =>
  asyncHandler(async (req: R, res) => void res.json({ success: true, data: await work(planner(req), req.params.id, req.params.reqId, req) }));

planRouter.get('/', on((w, p, r) => svc.getPlan(w, p, r)));
planRouter.post('/', rateLimit, on((w, p, r) => svc.startPlan(w, p, r)));
planRouter.delete('/', on(async (w, p, r) => { await svc.discardPlan(w, p, r); return { ok: true }; }));
planRouter.post('/items/:itemId/regenerate', rateLimit, on((w, p, r, req) => svc.regenerate(w, p, r, req.params.itemId, req.body?.hint)));
planRouter.post('/create', on((w, p, r, req) => svc.createItems(w, p, r, req.body ?? {})));
planRouter.post('/questions', on((w, p, r, req) => svc.sendQuestions(w, p, r, req.body?.questions)));
