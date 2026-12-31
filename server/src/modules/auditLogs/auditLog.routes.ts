import { Router } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requirePermission } from '../../middleware/requirePermission';
import { asyncHandler } from '../../utils/asyncHandler';
import { exportAuditLogs, listAuditLogs } from './auditLog.controller';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';

const router = Router();

router.use(authMiddleware);
router.get(
  '/',
  requirePermission(TASK_FLOW_PERMISSIONS.TASKFLOW.PLATFORM.AUDIT.READ),
  asyncHandler(listAuditLogs)
);
router.get('/export', requirePermission(TASK_FLOW_PERMISSIONS.TASKFLOW.PLATFORM.AUDIT.READ), asyncHandler(exportAuditLogs));

export const auditLogsRoutes = router;
