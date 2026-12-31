import { Router } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requireTaskflowUser } from '../../middleware/requireTaskflowUser';
import { asyncHandler } from '../../utils/asyncHandler';
import { validate } from '../../middleware/validate';
import {
  createOrganizationBody,
  organizationIdParam,
  inviteTfOrgMemberBody,
  updateTfOrgMemberBody,
  updateOrganizationBody,
} from './organizations.validation';
import * as controller from './organizations.controller';
import { z } from 'zod';

const router = Router();

router.use(authMiddleware, requireTaskflowUser);

const orgIdParams = validate(organizationIdParam, 'params');
const memberUserIdParams = validate(
  z.object({ id: z.string().min(1), userId: z.string().min(1) }),
  'params'
);

router.get('/', asyncHandler(controller.listOrganizations));
// A person's own pending workspace invitations, for the no-workspace page (AUT-342).
router.get('/invitations', asyncHandler(controller.listMyInvitations));
router.post('/invitations/:id/accept', orgIdParams, asyncHandler(controller.answerInvitation));
router.post('/invitations/:id/decline', orgIdParams, asyncHandler(controller.answerInvitation));
router.post('/', validate(createOrganizationBody, 'body'), asyncHandler(controller.createOrganization));
router.get('/:id', orgIdParams, asyncHandler(controller.getOrganization));
router.patch(
  '/:id',
  orgIdParams,
  validate(updateOrganizationBody, 'body'),
  asyncHandler(controller.patchOrganization)
);
router.post('/:id/switch', orgIdParams, asyncHandler(controller.switchOrganization));
// Owner only: export the whole workspace, and delete it after 30 days (AUT-345).
router.post('/:id/exports', orgIdParams, asyncHandler(controller.requestExport));
router.get('/:id/exports', orgIdParams, asyncHandler(controller.listExports));
router.get('/:id/exports/:exportId/file', asyncHandler(controller.downloadExport));
router.post('/:id/delete', orgIdParams, asyncHandler(controller.requestDelete));
router.post('/:id/delete/cancel', orgIdParams, asyncHandler(controller.cancelDelete));
router.get('/:id/members', orgIdParams, asyncHandler(controller.listMembers));
router.get('/:id/seats', orgIdParams, asyncHandler(controller.seats));
router.post(
  '/:id/members',
  orgIdParams,
  validate(inviteTfOrgMemberBody, 'body'),
  asyncHandler(controller.inviteMember)
);
router.patch(
  '/:id/members/:userId',
  memberUserIdParams,
  validate(updateTfOrgMemberBody, 'body'),
  asyncHandler(controller.patchMember)
);
router.delete('/:id/members/:userId', memberUserIdParams, asyncHandler(controller.deleteMember));
router.post('/:id/invitations', orgIdParams, asyncHandler(controller.sendInvitation));
router.get('/:id/invitations', orgIdParams, asyncHandler(controller.listInvitations));
router.post('/:id/invitations/:invitationId/resend', asyncHandler(controller.changeInvitation));
router.post('/:id/invitations/:invitationId/revoke', asyncHandler(controller.changeInvitation));
router.post('/:id/members/:userId/suspend', memberUserIdParams, asyncHandler(controller.suspendMember));
router.post('/:id/members/:userId/reactivate', memberUserIdParams, asyncHandler(controller.suspendMember));
router.post('/:id/owner/offer', orgIdParams, asyncHandler(controller.offerOwnership));
router.post('/:id/owner/accept', orgIdParams, asyncHandler(controller.answerOwnership));
router.post('/:id/owner/decline', orgIdParams, asyncHandler(controller.answerOwnership));

export const organizationsRoutes = router;
