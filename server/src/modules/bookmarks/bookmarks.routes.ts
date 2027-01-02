import { Router, Request, Response } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requireTaskflowUser } from '../../middleware/requireTaskflowUser';
import { asyncHandler } from '../../utils/asyncHandler';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId } from '../crm/crmWorkspace';
import * as svc from './bookmarks.service';
import * as defaults from './defaultPins.service';

/** /api/bookmarks — the caller's own Quick Access pins in the active workspace (AUT-383). No extra permission. */
function viewer(req: Request): svc.BookmarkViewer {
  if (!req.user?.id) throw new ApiError(401, 'Unauthorized');
  return {
    orgId: requireWorkspaceId(req.activeOrganizationId),
    userId: req.user.id,
    role: req.user.role,
    permissions: req.user.permissions ?? [],
  };
}

const body = (req: Request) => (req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {});

const router = Router();
router.use(authMiddleware, requireTaskflowUser);

router.get('/', asyncHandler(async (req: Request, res: Response) => {
  const v = viewer(req);
  // A new member's one-time copy of the workspace defaults (AUT-394).
  await defaults.applyDefaultPins(v);
  res.json({ success: true, data: await svc.listBookmarks(v) });
}));
// The workspace's default pins, for its admins (AUT-394).
router.get('/defaults', asyncHandler(async (req: Request, res: Response) => {
  res.json({ success: true, data: await defaults.listDefaultPins(viewer(req)) });
}));
router.put('/defaults', asyncHandler(async (req: Request, res: Response) => {
  res.json({ success: true, data: await defaults.setDefaultPins(viewer(req), body(req)) });
}));
router.get('/state', asyncHandler(async (req: Request, res: Response) => {
  res.json({ success: true, data: await svc.bookmarkState(viewer(req), req.query) });
}));
router.post('/', asyncHandler(async (req: Request, res: Response) => {
  const { item, created } = await svc.pinBookmark(viewer(req), body(req));
  res.status(created ? 201 : 200).json({ success: true, data: { item, created } });
}));
router.put('/order', asyncHandler(async (req: Request, res: Response) => {
  res.json({ success: true, data: await svc.reorderBookmarks(viewer(req), body(req)) });
}));
router.delete('/unavailable', asyncHandler(async (req: Request, res: Response) => {
  res.json({ success: true, data: await svc.removeUnavailableBookmarks(viewer(req)) });
}));
router.patch('/:id', asyncHandler(async (req: Request, res: Response) => {
  res.json({ success: true, data: { item: await svc.renameBookmark(viewer(req), req.params.id, body(req)) } });
}));
router.delete('/:id', asyncHandler(async (req: Request, res: Response) => {
  await svc.unpinBookmark(viewer(req), req.params.id);
  res.json({ success: true, data: { removed: true } });
}));

export const bookmarksRoutes = router;
