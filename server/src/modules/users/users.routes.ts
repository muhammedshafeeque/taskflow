import { Router, type Request, type Response } from 'express';
import { listAccountRequests, cancelAccountRequest } from '../hrms/accountLink';
import { requireWorkspaceId } from '../crm/crmWorkspace';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requireAnyPermission, requirePermission } from '../../middleware/requirePermission';
import { grantActorOf } from '../auth/grantGuard';
import { listExceptions, reviewException } from './exceptions.service';
import { requireTaskflowUser } from '../../middleware/requireTaskflowUser';
import {
  getUsers,
  getUserById,
  updateUserHandler,
  updatePermissionOverridesHandler,
  inviteUserHandler,
  resetTwoFactor,
  userIdParamHandler,
} from './users.controller';
import { asyncHandler } from '../../utils/asyncHandler';
import { requireUserInWorkspace } from './userInWorkspace';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';

const router = Router();

router.use(authMiddleware);
router.use(requireTaskflowUser);

router.get('/', requirePermission(TASK_FLOW_PERMISSIONS.AUTH.USER.LIST), asyncHandler(getUsers));
// New hires waiting for an account (AUT-35): hiring asked, someone who adds users creates it.
router.get(
  '/account-requests',
  requirePermission(TASK_FLOW_PERMISSIONS.AUTH.USER.CREATE),
  asyncHandler(async (req: Request & { activeOrganizationId?: string }, res: Response) => {
    res.json({ success: true, data: await listAccountRequests(requireWorkspaceId(req.activeOrganizationId)) });
  })
);
router.post(
  '/account-requests/:employeeId/cancel',
  requirePermission(TASK_FLOW_PERMISSIONS.AUTH.USER.CREATE),
  asyncHandler(async (req: Request & { activeOrganizationId?: string; user?: { id: string } }, res: Response) => {
    res.json({ success: true, data: await cancelAccountRequest(requireWorkspaceId(req.activeOrganizationId), req.params.employeeId, req.user!.id) });
  })
);
// One-person exceptions (AUT-99): the list and its reviews, for the people of this workspace.
router.get(
  '/exceptions',
  requirePermission(TASK_FLOW_PERMISSIONS.AUTH.USER.READ),
  requireAnyPermission([TASK_FLOW_PERMISSIONS.AUTH.ROLE.READ, TASK_FLOW_PERMISSIONS.AUTH.ROLE.MANAGE_ALL]),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await listExceptions(req.activeOrganizationId, req.query) });
  })
);
router.post(
  '/:id/exceptions/review',
  requirePermission(TASK_FLOW_PERMISSIONS.AUTH.USER.UPDATE),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await reviewException(req.activeOrganizationId, req.params.id, req.body ?? {}, grantActorOf(req)) });
  })
);
// AUT-225: one person's routes only reach members of the active workspace, like the list does.
router.get('/:id', ...userIdParamHandler, requirePermission(TASK_FLOW_PERMISSIONS.AUTH.USER.READ), requireUserInWorkspace, asyncHandler(getUserById));
router.post('/invite', requirePermission(TASK_FLOW_PERMISSIONS.AUTH.USER.CREATE), ...inviteUserHandler);
router.patch('/:id', requirePermission(TASK_FLOW_PERMISSIONS.AUTH.USER.UPDATE), requireUserInWorkspace, updateUserHandler);
router.post(
  '/:id/reset-two-factor',
  requirePermission(TASK_FLOW_PERMISSIONS.AUTH.USER.UPDATE),
  requireUserInWorkspace,
  asyncHandler(resetTwoFactor)
);
router.patch(
  '/:id/permissions',
  requirePermission(TASK_FLOW_PERMISSIONS.AUTH.USER.UPDATE),
  requireUserInWorkspace,
  ...updatePermissionOverridesHandler
);

export const usersRoutes = router;
