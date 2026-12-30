import { Router } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import {
  createWorkLogHandler,
  getWorkLogs,
  updateWorkLogHandler,
  deleteWorkLog,
  workLogIdParamHandler,
  issueIdParamHandler,
} from './workLogs.controller';
import { asyncHandler } from '../../utils/asyncHandler';
import { requireIssuePermission } from '../../middleware/requireIssuePermission';
import { PROJECT_PERMISSIONS } from '../../shared/constants/permissions';

const router = Router({ mergeParams: true });

router.use(authMiddleware);

const readWorkLog = requireIssuePermission(PROJECT_PERMISSIONS.WORK_LOG.WORK_LOG.READ, 'issueId');
const createWorkLog = requireIssuePermission(PROJECT_PERMISSIONS.WORK_LOG.WORK_LOG.CREATE, 'issueId');
// Whoever may log time may also correct or remove their own (AUT-291). The service only ever changes the caller's
// own work logs, and never ones in a submitted or approved timesheet, so this lets no one touch anyone else's time.
const WL = PROJECT_PERMISSIONS.WORK_LOG.WORK_LOG;
const updateWorkLog = requireIssuePermission([WL.UPDATE, WL.CREATE], 'issueId');
const deleteWorkLogPerm = requireIssuePermission([WL.DELETE, WL.CREATE], 'issueId');

router.get('/', ...issueIdParamHandler, readWorkLog, asyncHandler(getWorkLogs));
router.post('/', ...issueIdParamHandler, createWorkLog, ...createWorkLogHandler);
router.patch('/:id', ...workLogIdParamHandler, updateWorkLog, ...updateWorkLogHandler);
router.delete('/:id', ...workLogIdParamHandler, deleteWorkLogPerm, asyncHandler(deleteWorkLog));

export const workLogsRoutes = router;
