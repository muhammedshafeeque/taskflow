import { Router, type Request } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requireAnyPermission, requirePermission } from '../../middleware/requirePermission';
import { requireTaskflowUser } from '../../middleware/requireTaskflowUser';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { asyncHandler } from '../../utils/asyncHandler';
import * as service from './radar.service';

const T = TASK_FLOW_PERMISSIONS.TASKFLOW;
const open = requireAnyPermission([T.RADAR.READ, T.RADAR.MANAGE, T.PLATFORM.EXECUTIVE.READ]);
// Read-only executives see the radar but give no one work (AUT-233).
const assign = requireAnyPermission([T.RADAR.READ, T.RADAR.MANAGE]);
const manage = requirePermission(T.RADAR.MANAGE);
const ws = (req: Request) => service.radarOrg(req.activeOrganizationId);
const me = (req: Request) => ({ userId: req.user!.id, permissions: req.user!.permissions ?? [] });
const handle = (work: (req: Request) => Promise<unknown>, status = 200) => asyncHandler(async (req: Request, res) => void res.status(status).json({ success: true, data: await work(req) }));

const router = Router();
router.use(authMiddleware, requireTaskflowUser);

router.get('/', open, handle((req) => service.getRadar(ws(req), me(req), req.query.fresh === '1')));
router.get('/risks/:ring/:type/:id', open, handle((req) => service.getRisk(ws(req), me(req), req.params.ring, req.params.type, req.params.id)));
router.get('/settings', manage, handle((req) => service.getSettings(ws(req))));
router.put('/settings', manage, handle((req) => service.saveSettings(ws(req), req.user!.id, req.body ?? {})));
router.post('/follow-ups', assign, handle((req) => service.addFollowUp(ws(req), me(req), req.body ?? {}), 201));
// Someone asked to follow up may not have the radar itself: their own follow-ups need no permission.
router.get('/follow-ups', handle((req) => service.myFollowUps(ws(req), me(req))));
router.post('/follow-ups/:id/done', handle((req) => service.closeFollowUp(ws(req), me(req), req.params.id, req.body?.outcome)));

export const radarRoutes = router;
