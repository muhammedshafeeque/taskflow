import { Router, type Request } from 'express';
import { asyncHandler } from '../../../utils/asyncHandler';
import { ApiError } from '../../../utils/ApiError';
import { rateLimit } from '../ai.guards';
import * as service from './meetings.service';

/** Mounted at /ai/meetings, behind sign-in. Notes belong to the person who pasted them; rights are checked per item. */
const router = Router();

function writer(req: Request): service.Writer {
  if (!req.activeOrganizationId) throw new ApiError(400, 'Choose a workspace first');
  const u = req.user!;
  return { id: u.id, name: u.name, permissions: u.permissions ?? [], orgId: req.activeOrganizationId, authorization: String(req.headers.authorization) };
}

router.get('/', asyncHandler(async (req, res) => void res.json({ success: true, data: await service.listMeetings(writer(req)) })));
router.post('/', rateLimit, asyncHandler(async (req, res) => void res.status(201).json({ success: true, data: await service.propose(writer(req), req.body ?? {}) })));
router.get('/records', asyncHandler(async (req, res) => void res.json({ success: true, data: await service.searchRecords(writer(req), String(req.query.q ?? '')) })));
router.get('/projects/:projectId', asyncHandler(async (req, res) => void res.json({ success: true, data: await service.projectOptions(writer(req), req.params.projectId) })));
router.get('/:id', asyncHandler(async (req, res) => void res.json({ success: true, data: await service.getMeeting(writer(req), req.params.id) })));
router.post('/:id/create', asyncHandler(async (req, res) => void res.json({ success: true, data: await service.createItems(writer(req), req.params.id, req.body ?? {}) })));
router.delete('/:id', asyncHandler(async (req, res) => {
  await service.removeMeeting(writer(req), req.params.id);
  res.json({ success: true });
}));

export const meetingRoutes = router;
