/** The invitation link (AUT-348): read it, make an account from it, or answer it once signed in. */
import { Router, type Request, type Response } from 'express';
import { asyncHandler } from '../../utils/asyncHandler';
import { authMiddleware } from '../../middleware/auth.middleware';
import { publicLimiter } from '../../middleware/rateLimit';
import * as inv from './workspaceInvitations';

const router = Router();

router.get('/:token', publicLimiter, asyncHandler(async (req: Request, res: Response) => {
  res.json({ success: true, data: await inv.describeInvitation(req.params.token) });
}));
router.post('/:token/sign-up', publicLimiter, asyncHandler(async (req: Request, res: Response) => {
  res.status(201).json({ success: true, data: await inv.signUpFromInvitation(req.params.token, req.body ?? {}) });
}));
router.post('/:token/accept', authMiddleware, asyncHandler(async (req: Request, res: Response) => {
  res.json({ success: true, data: await inv.acceptInvitation(req.params.token, String(req.user?.id)) });
}));
router.post('/:token/decline', authMiddleware, asyncHandler(async (req: Request, res: Response) => {
  await inv.declineInvitation(req.params.token, String(req.user?.id));
  res.json({ success: true, data: { declined: true } });
}));

export const workspaceInvitationRoutes = router;
