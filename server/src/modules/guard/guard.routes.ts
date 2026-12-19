import { Router, type Request } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requireAnyPermission, requirePermission } from '../../middleware/requirePermission';
import { requireTaskflowUser } from '../../middleware/requireTaskflowUser';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { asyncHandler } from '../../utils/asyncHandler';
import * as service from './guard.service';

const G = TASK_FLOW_PERMISSIONS.TASKFLOW.GUARD;
const open = requireAnyPermission([G.FINANCE, G.ACCESS, G.MANAGE]);
const manage = requirePermission(G.MANAGE);
const ws = (req: Request) => service.guardOrg(req.activeOrganizationId);
const me = (req: Request) => ({ userId: req.user!.id, permissions: req.user!.permissions ?? [] });
const handle = (work: (req: Request) => Promise<unknown>) => asyncHandler(async (req: Request, res) => void res.json({ success: true, data: await work(req) }));

const router = Router();
router.use(authMiddleware, requireTaskflowUser);

router.get('/settings', manage, handle((req) => service.getSettings(ws(req))));
router.put('/settings', manage, handle((req) => service.saveSettings(ws(req), me(req), req.body ?? {})));
// Says only that it ran: whoever runs it may be in what it finds.
router.post('/run', manage, handle(async (req) => ({ failed: (await service.runGuard(ws(req))).failed.length })));
router.get('/alerts', open, handle((req) => service.listAlerts(ws(req), me(req), req.query)));
router.get('/alerts/:id', open, handle((req) => service.getAlert(ws(req), me(req), req.params.id)));
router.post('/alerts/:id/decide', open, handle((req) => service.decide(ws(req), me(req), req.params.id, req.body ?? {})));
router.post('/alerts/:id/owner', open, handle((req) => service.setOwner(ws(req), me(req), req.params.id, req.body?.ownerId)));
router.post('/alerts/:id/notes', open, handle((req) => service.addNote(ws(req), me(req), req.params.id, req.body?.note)));

export const guardRoutes = router;
