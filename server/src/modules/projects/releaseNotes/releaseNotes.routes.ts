/** Release notes (AUT-118): project routes at /projects/:id/release-notes, and the customer portal's list. */
import { Router, type Request, type Response } from 'express';
import { asyncHandler } from '../../../utils/asyncHandler';
import { requireProjectPermission } from '../../../middleware/requireProjectPermission';
import { PROJECT_PERMISSIONS, TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';
import { userHasPermission } from '../../../shared/constants/legacyPermissionMap';
import { aiActor } from '../../ai/ai.guards';
import { customerAuthMiddleware } from '../../customer-portal/middleware/customerAuth.middleware';
import * as notes from './releaseNotes.service';

type R = Request & { user?: { id: string; permissions?: string[] }; params: Record<string, string> };
const ok = (res: Response, data: unknown) => res.json({ success: true, data });
const V = PROJECT_PERMISSIONS.VERSION.VERSION;
const TICKET = TASK_FLOW_PERMISSIONS.TASKFLOW.SERVICE.TICKET;
/** Support notes name customers' tickets: only for people who may read tickets. */
const seesSupport = (req: R) => [TICKET.READ, TICKET.LIST].some((p) => userHasPermission(req.user?.permissions ?? [], p));

export const releaseNotesRouter = Router({ mergeParams: true });
const r = releaseNotesRouter;
r.get('/', requireProjectPermission(V.READ), asyncHandler(async (req: R, res) => ok(res, await notes.listReleaseNotes(String(req.activeOrganizationId), req.params.id, req.query.versionId ? String(req.query.versionId) : undefined, seesSupport(req)))));
r.post('/draft', requireProjectPermission(V.RELEASE), asyncHandler(async (req: R, res) => {
  const b = req.body ?? {};
  ok(res, await notes.draftReleaseNotes(aiActor(req), req.params.id, String(b.versionId ?? ''), b.environmentId ? String(b.environmentId) : null, { internalLabels: b.internalLabels }));
}));
r.patch('/:noteId', requireProjectPermission(V.RELEASE), asyncHandler(async (req: R, res) => ok(res, await notes.updateReleaseNotes(aiActor(req), req.params.id, req.params.noteId, req.body ?? {}, seesSupport(req)))));
r.post('/:noteId/publish', requireProjectPermission(V.RELEASE), asyncHandler(async (req: R, res) => ok(res, await notes.publishReleaseNotes(aiActor(req), req.params.id, req.params.noteId, req.body ?? {}, seesSupport(req)))));

export const customerReleaseNotesRoutes = Router();
customerReleaseNotesRoutes.get('/', customerAuthMiddleware, asyncHandler(async (req: Request, res: Response) => {
  ok(res, await notes.portalReleaseNotes((req as Request & { customerUser?: { orgId: string } }).customerUser!.orgId));
}));
