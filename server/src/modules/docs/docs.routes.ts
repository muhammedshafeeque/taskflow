import { Router } from 'express';
import { docsBodies } from '../../shared/routeBodies';
import { authMiddleware } from '../../middleware/auth.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import * as ctrl from './docs.controller';
import { z } from 'zod';
import { describeBody, validate } from '../../middleware/validate';
import { DOC_SPACE_AUDIENCES } from './models/docSpace.model';

/**
 * Space fields, checked here so api_endpoints can list them (AUT-285). Unknown fields pass on to the service,
 * which refuses them by name rather than dropping them.
 */
const projectRef = z.union([z.string(), z.object({ id: z.string().optional(), _id: z.string().optional(), key: z.string().optional() }).passthrough()]);
const spaceFields = {
  key: z.string().optional().describe('2 to 10 letters and digits, starting with a letter'),
  name: z.string().optional(),
  description: z.string().nullable().optional(),
  icon: z.string().nullable().optional(),
  color: z.string().nullable().optional(),
  projectIds: z.array(projectRef).optional().describe('Project ids or keys to link'),
  projects: z.array(projectRef).optional().describe('Same as projectIds'),
  audience: z.enum(DOC_SPACE_AUDIENCES).optional(),
  audienceRole: z.enum(['editor', 'viewer']).optional(),
  members: z.array(z.object({ userId: z.string(), role: z.string() }).passthrough()).optional(),
  archived: z.boolean().optional(),
  homePageId: z.string().nullable().optional(),
};
const createSpaceBody = z.object({ ...spaceFields, key: z.string(), name: z.string() }).passthrough();
const updateSpaceBody = z.object(spaceFields).passthrough();

/**
 * Knowledge spaces and pages. Access is decided per space (audience + member roles) in docs.access.ts;
 * the only global permissions are creating spaces and docs admin.
 */
const router = Router();

router.use(authMiddleware);

router.get('/me', asyncHandler(ctrl.getMe));
router.get('/overview', asyncHandler(ctrl.overview));
router.get('/search', asyncHandler(ctrl.search));
router.get('/links', asyncHandler(ctrl.links));
router.get('/options', asyncHandler(ctrl.options));
router.get('/lookup/issues', asyncHandler(ctrl.lookupIssues));

router.get('/spaces', asyncHandler(ctrl.listSpaces));
router.post('/spaces', validate(createSpaceBody), asyncHandler(ctrl.createSpace));
router.get('/spaces/:key', asyncHandler(ctrl.getSpace));
router.patch('/spaces/:key', validate(updateSpaceBody), asyncHandler(ctrl.updateSpace));
router.delete('/spaces/:key', asyncHandler(ctrl.deleteSpace));
router.post('/spaces/:key/star', asyncHandler(ctrl.starSpace));
router.get('/spaces/:key/tree', asyncHandler(ctrl.spaceTree));
router.get('/spaces/:key/trash', asyncHandler(ctrl.spaceTrash));

router.post('/pages', describeBody(docsBodies.createPage), asyncHandler(ctrl.createPage));
router.get('/pages/:id', asyncHandler(ctrl.getPage));
router.patch('/pages/:id', describeBody(docsBodies.updatePage), asyncHandler(ctrl.updatePage));
router.delete('/pages/:id', asyncHandler(ctrl.deletePage));
router.post('/pages/:id/restore', asyncHandler(ctrl.restorePage));
router.post('/pages/:id/move', describeBody(docsBodies.movePage), asyncHandler(ctrl.movePage));
router.post('/pages/:id/star', asyncHandler(ctrl.starPage));
router.get('/pages/:id/versions', asyncHandler(ctrl.listVersions));
router.get('/pages/:id/versions/:version', asyncHandler(ctrl.getVersion));
router.post('/pages/:id/versions/:version/restore', asyncHandler(ctrl.restoreVersion));
router.get('/pages/:id/comments', asyncHandler(ctrl.listComments));
router.post('/pages/:id/comments', asyncHandler(ctrl.addComment));
router.patch('/pages/:id/comments/:commentId', asyncHandler(ctrl.updateComment));
router.delete('/pages/:id/comments/:commentId', asyncHandler(ctrl.deleteComment));

export const docsRoutes = router;
