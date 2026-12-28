import { Router } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requireAnyPermission, requirePermission } from '../../middleware/requirePermission';
import { asyncHandler } from '../../utils/asyncHandler';
import {
  getDashboardStats,
  getDashboardOverview,
  getWorkloadStats,
  getPortfolioStats,
  getExecutiveStats,
  getDefectMetrics,
  getCostUsage,
  getEstimatesStats,
  getProjectMetrics,
  getPerformanceReportUsersHandler,
  getPerformanceReportHandler,
  exportPerformanceReportExcelHandler,
} from './dashboard.controller';
import { getPortfolioTimeline } from '../timeline/timeline.controller';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { getHealthSettings, saveHealthSettings } from './healthRules';
import { requireWorkspaceId } from '../crm/crmWorkspace';

const router = Router();

router.use(authMiddleware);

/** The rules behind the project and customer health colours (AUT-243). */
const CORE = TASK_FLOW_PERMISSIONS.TASKFLOW.CORE.COMPANY;
const healthManage = [CORE.UPDATE, TASK_FLOW_PERMISSIONS.TASKFLOW.PLATFORM.SETTINGS.MANAGE];
const wsOf = (req: unknown) => requireWorkspaceId((req as { activeOrganizationId?: string }).activeOrganizationId);
router.get('/health-settings', requireAnyPermission([CORE.READ, ...healthManage]), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await getHealthSettings(wsOf(req)) });
}));
router.put('/health-settings', requireAnyPermission(healthManage), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await saveHealthSettings(wsOf(req), (req as { user?: { id?: string } }).user?.id ?? '', req.body ?? {}) });
}));
router.get('/stats', asyncHandler(getDashboardStats));
router.get('/overview', asyncHandler(getDashboardOverview));
router.get('/workload', asyncHandler(getWorkloadStats));
router.get('/portfolio', asyncHandler(getPortfolioStats));
router.get('/portfolio/timeline', asyncHandler(getPortfolioTimeline));
router.get(
  '/executive',
  requirePermission(TASK_FLOW_PERMISSIONS.TASKFLOW.PLATFORM.EXECUTIVE.READ),
  asyncHandler(getExecutiveStats)
);
router.get('/defect-metrics', asyncHandler(getDefectMetrics));
router.get('/cost-usage', requirePermission(TASK_FLOW_PERMISSIONS.TASKFLOW.COST_REPORT.VIEW), asyncHandler(getCostUsage));
router.get('/estimates', asyncHandler(getEstimatesStats));
router.get('/project-metrics', asyncHandler(getProjectMetrics));
router.get('/performance-report/users', ...getPerformanceReportUsersHandler);
router.get('/performance-report/export', ...exportPerformanceReportExcelHandler);
router.get('/performance-report', ...getPerformanceReportHandler);

export const dashboardRoutes = router;
