import { Router, type Request, type Response, type NextFunction } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import {
  createIssueHandler,
  getIssues,
  getIssueById,
  getIssueByKey,
  getIssueHistory,
  getIssueAdoHistory,
  getSubtasks,
  getIssueRollup,
  getIssueLinks,
  addIssueLinkHandler,
  deleteIssueLinkHandler,
  watchIssue,
  unwatchIssue,
  getWatchers,
  getWatchingStatus,
  getWatchingStatusBatch,
  searchIssues,
  searchByJql,
  searchGlobalQueryHandler,
  jqlQueryHandler,
  updateIssueHandler,
  getQuickFilterCounts,
  deleteIssue,
  bulkUpdateHandler,
  bulkDeleteHandler,
  backlogOrderHandler,
  rankIssueHandler,
  exportIssuesHandler,
  issueIdParamHandler,
  searchIssuesQueryHandler,
  byKeyQueryHandler,
  cloneIssueHandler,
  movePreviewHandler,
  moveIssueHandler,
} from './issues.controller';
import { asyncHandler } from '../../utils/asyncHandler';
import { PROJECT_PERMISSIONS } from '../../shared/constants/permissions';
import { requireIssuePermission, requireProjectPermissionFromBody } from '../../middleware/requireIssuePermission';
import { requireProjectPermission } from '../../middleware/requireProjectPermission';
import { requireTaskflowUser } from '../../middleware/requireTaskflowUser';
import {
  listStageEstimates,
  getEstimateSummary,
  submitStageEstimatesHandler,
  approveEstimateHandler,
  rejectEstimateHandler,
} from '../stageEstimates/stageEstimate.controller';
import { validate } from '../../middleware/validate';
import { getIssueTime } from './issueTime.service';
import { setLag as setLinkLag } from './issueLinks.service';
import { z } from 'zod';
import { stageEstimatesValidation } from '../stageEstimates/stageEstimate.validation';

const router = Router();

router.use(authMiddleware);
router.use(requireTaskflowUser);

router.get('/', asyncHandler(getIssues));
router.get('/quick-filters/counts', asyncHandler(getQuickFilterCounts));
/** `projectId` / `projectKey` are accepted wherever `project` is (AUT-66). */
const projectAlias = (req: Request, _res: Response, next: NextFunction) => {
  const q = req.query as Record<string, unknown>;
  if (!q.project && (q.projectId || q.projectKey)) q.project = q.projectId ?? q.projectKey;
  next();
};
router.get('/search', projectAlias, searchIssuesQueryHandler, requireProjectPermission(PROJECT_PERMISSIONS.ISSUE.ISSUE.READ, { query: 'project' }), asyncHandler(searchIssues));
router.get('/jql', ...jqlQueryHandler, asyncHandler(searchByJql));
router.get('/search-global', ...searchGlobalQueryHandler);
router.get('/by-key', projectAlias, byKeyQueryHandler, requireProjectPermission(PROJECT_PERMISSIONS.ISSUE.ISSUE.READ, { query: 'project' }), asyncHandler(getIssueByKey));
router.get('/export', ...exportIssuesHandler);
router.get('/watching-status', asyncHandler(getWatchingStatusBatch));
router.post('/', requireProjectPermissionFromBody(PROJECT_PERMISSIONS.ISSUE.ISSUE.CREATE), ...createIssueHandler);
router.patch('/bulk', bulkUpdateHandler);
router.delete('/bulk', bulkDeleteHandler);
router.put('/backlog-order', ...backlogOrderHandler);

const readIssue = requireIssuePermission(PROJECT_PERMISSIONS.ISSUE.ISSUE.READ);
const updateIssue = requireIssuePermission(PROJECT_PERMISSIONS.ISSUE.ISSUE.UPDATE);
const deleteIssuePerm = requireIssuePermission(PROJECT_PERMISSIONS.ISSUE.ISSUE.DELETE);
const estimateSubmit = requireIssuePermission(PROJECT_PERMISSIONS.ISSUE.ESTIMATE.SUBMIT);
const estimateApprove = requireIssuePermission(PROJECT_PERMISSIONS.ISSUE.ESTIMATE.APPROVE);
const estimateView = requireIssuePermission(PROJECT_PERMISSIONS.ISSUE.ESTIMATE.VIEW);

router.get('/:id/history', ...issueIdParamHandler, readIssue, asyncHandler(getIssueHistory));
router.get('/:id/ado-history', ...issueIdParamHandler, readIssue, asyncHandler(getIssueAdoHistory));
router.get('/:id/subtasks', ...issueIdParamHandler, readIssue, asyncHandler(getSubtasks));
router.get('/:id/rollup', ...issueIdParamHandler, readIssue, asyncHandler(getIssueRollup));
// Original, logged and remaining time, rolled up over sub-tasks (AUT-127).
router.get('/:id/time', ...issueIdParamHandler, readIssue, asyncHandler(async (req: Request, res: Response) => {
  res.json({ success: true, data: await getIssueTime(req.params.id) });
}));
router.get('/:id/links', ...issueIdParamHandler, readIssue, asyncHandler(getIssueLinks));
router.post('/:id/links', readIssue, addIssueLinkHandler);
router.delete('/:id/links/:linkId', readIssue, deleteIssueLinkHandler);
// Lag or lead on a blocks link (AUT-130).
router.patch(
  '/:id/links/:linkId',
  updateIssue,
  validate(z.object({ lagDays: z.number().int().min(-365).max(365) }), 'body'),
  asyncHandler(async (req: Request, res: Response) => {
    const userId = (req as Request & { user?: { id?: string } }).user?.id ?? '';
    res.json({ success: true, data: await setLinkLag(req.params.linkId, req.params.id, req.body.lagDays, userId) });
  })
);
router.post('/:id/watch', ...issueIdParamHandler, readIssue, asyncHandler(watchIssue));
router.delete('/:id/watch', ...issueIdParamHandler, readIssue, asyncHandler(unwatchIssue));
router.get('/:id/watchers', ...issueIdParamHandler, readIssue, asyncHandler(getWatchers));
router.get('/:id/watching', ...issueIdParamHandler, readIssue, asyncHandler(getWatchingStatus));

router.get(
  '/:id/stage-estimates',
  validate(stageEstimatesValidation.issueIdParam.shape.params, 'params'),
  readIssue,
  estimateView,
  asyncHandler(listStageEstimates)
);
router.get(
  '/:id/estimate-summary',
  validate(stageEstimatesValidation.issueIdParam.shape.params, 'params'),
  readIssue,
  estimateView,
  asyncHandler(getEstimateSummary)
);
router.put('/:id/stage-estimates', estimateSubmit, ...submitStageEstimatesHandler);
router.post('/:id/stage-estimates/:estimateId/approve', estimateApprove, ...approveEstimateHandler);
router.post('/:id/stage-estimates/:estimateId/reject', estimateApprove, ...rejectEstimateHandler);

// Clone needs read here and create in the project; move needs delete here and create in the target (AUT-125).
router.post('/:id/clone', ...issueIdParamHandler, readIssue, ...cloneIssueHandler);
router.get('/:id/move-preview', ...issueIdParamHandler, deleteIssuePerm, ...movePreviewHandler);
router.post('/:id/move', ...issueIdParamHandler, deleteIssuePerm, ...moveIssueHandler);
router.get('/:id', ...issueIdParamHandler, readIssue, asyncHandler(getIssueById));
router.patch('/:id', updateIssue, updateIssueHandler);
router.put('/:id/rank', updateIssue, ...rankIssueHandler);
router.delete('/:id', ...issueIdParamHandler, deleteIssuePerm, asyncHandler(deleteIssue));

export const issuesRoutes = router;
