import { Router, type Request } from 'express';
import { requirePermission } from '../../../middleware/requirePermission';
import { asyncHandler } from '../../../utils/asyncHandler';
import { ApiError } from '../../../utils/ApiError';
import { TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';
import * as service from './ask.service';

/** Mounted at /ai/ask, behind sign-in. Every question belongs to the person who asked it. */
const router = Router();

function asker(req: Request): service.Asker {
  if (!req.activeOrganizationId) throw new ApiError(400, 'Choose a workspace first');
  const u = req.user!;
  return { user: { id: u.id, name: u.name, email: u.email, role: u.role, permissions: u.permissions ?? [] }, orgId: req.activeOrganizationId, authorization: String(req.headers.authorization) };
}

const admin = requirePermission(TASK_FLOW_PERMISSIONS.TASKFLOW.PLATFORM.SETTINGS.MANAGE);

router.get('/config', asyncHandler(async (req, res) => void res.json({ success: true, data: await service.getConfig(asker(req)) })));
router.get('/settings', admin, asyncHandler(async (req, res) => void res.json({ success: true, data: await service.getSettings(asker(req).orgId) })));
router.patch('/settings', admin, asyncHandler(async (req, res) => void res.json({ success: true, data: await service.saveSettings(asker(req).orgId, req.body ?? {}, req.user!.id) })));

router.get('/', asyncHandler(async (req, res) => void res.json({ success: true, data: await service.listQuestions(asker(req)) })));
router.post('/', asyncHandler(async (req, res) => void res.status(201).json({ success: true, data: await service.ask(asker(req), req.body ?? {}) })));
router.get('/:id', asyncHandler(async (req, res) => void res.json({ success: true, data: await service.getQuestion(asker(req), req.params.id) })));
router.patch('/:id', asyncHandler(async (req, res) => void res.json({ success: true, data: await service.saveView(asker(req), req.params.id, req.body?.savedAs) })));
router.delete('/:id', asyncHandler(async (req, res) => {
  await service.removeQuestion(asker(req), req.params.id);
  res.json({ success: true });
}));
router.post('/:id/again', asyncHandler(async (req, res) => void res.json({ success: true, data: await service.askAgain(asker(req), req.params.id) })));
router.post('/:id/actions/:actionId/:decision(confirm|dismiss)', asyncHandler(async (req, res) =>
  void res.json({ success: true, data: await service.decideAction(asker(req), req.params.id, req.params.actionId, req.params.decision === 'confirm') })));

export const askRoutes = router;
