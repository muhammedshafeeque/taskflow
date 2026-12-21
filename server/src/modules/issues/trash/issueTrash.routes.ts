import { Router, type Request, type Response } from 'express';
import { requireProjectPermission } from '../../../middleware/requireProjectPermission';
import { asyncHandler } from '../../../utils/asyncHandler';
import { PROJECT_PERMISSIONS } from '../../../shared/constants/permissions';
import type { AuthPayload } from '../../../types/express';
import * as trash from './issueTrash.service';

/** /projects/:id/trash (AUT-121): deleted issues, for those who may delete issues in the project. */
export const issueTrashRouter = Router({ mergeParams: true });
type R = Request & { user?: AuthPayload };
const DEL = requireProjectPermission(PROJECT_PERMISSIONS.ISSUE.ISSUE.DELETE);
const ok = (res: Response, data: unknown) => res.json({ success: true, data });

issueTrashRouter.get('/', DEL, asyncHandler(async (req: R, res) => ok(res, await trash.listTrash(req.params.id))));
issueTrashRouter.post('/:trashId/restore', DEL, asyncHandler(async (req: R, res) => ok(res, await trash.restoreTrash(req.params.id, req.params.trashId, req.user!.id))));
issueTrashRouter.delete('/:trashId', DEL, asyncHandler(async (req: R, res) => ok(res, await trash.purgeTrash(req.params.id, req.params.trashId, req.user!.id))));
