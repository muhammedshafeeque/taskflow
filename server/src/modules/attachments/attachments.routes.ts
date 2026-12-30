import { Router } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import {
  getAttachments,
  createAttachmentHandler,
  deleteAttachmentHandler,
  issueIdParamHandler,
  getDeletedAttachments,
  restoreAttachmentHandler,
} from './attachments.controller';
import { asyncHandler } from '../../utils/asyncHandler';

const router = Router({ mergeParams: true });

router.use(authMiddleware);

router.get('/', ...issueIdParamHandler, asyncHandler(getAttachments));
router.get('/deleted', ...issueIdParamHandler, asyncHandler(getDeletedAttachments));
router.post('/', createAttachmentHandler);
router.delete('/:id', deleteAttachmentHandler);
router.post('/:id/restore', restoreAttachmentHandler);

export const attachmentsRoutes = router;
