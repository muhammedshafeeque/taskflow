import { Router, type Request } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requireAnyPermission, requirePermission } from '../../middleware/requirePermission';
import { requireTaskflowUser } from '../../middleware/requireTaskflowUser';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { asyncHandler } from '../../utils/asyncHandler';
import { grantActorOf } from '../auth/grantGuard';
import { requireWorkspaceId } from '../crm/crmWorkspace';
import { deleteIdentity, listIdentities, saveIdentity } from './automations.identity';
import * as service from './automations.service';

const A = TASK_FLOW_PERMISSIONS.TASKFLOW.AUTOMATION;
const read = requireAnyPermission([A.READ, A.MANAGE]);
const manage = requirePermission(A.MANAGE);
const ws = (req: Request) => requireWorkspaceId(req.activeOrganizationId);

const router = Router();
router.use(authMiddleware, requireTaskflowUser);
const handle = (work: (req: Request) => Promise<unknown>, status = 200) => asyncHandler(async (req: Request, res) => void res.status(status).json({ success: true, data: await work(req) }));

router.get('/catalog', read, handle(() => service.catalog()));
router.get('/options', manage, handle((req) => service.options(ws(req), grantActorOf(req))));
router.get('/settings', read, handle((req) => service.getSettings(ws(req))));
router.put('/settings', manage, handle((req) => service.saveSettings(ws(req), grantActorOf(req), req.body ?? {})));

router.get('/identities', read, handle((req) => listIdentities(ws(req))));
router.post('/identities', manage, handle((req) => saveIdentity(ws(req), grantActorOf(req), req.body ?? {}), 201));
router.put('/identities/:id', manage, handle((req) => saveIdentity(ws(req), grantActorOf(req), req.body ?? {}, req.params.id)));
router.delete('/identities/:id', manage, handle((req) => deleteIdentity(ws(req), req.user!.id, req.params.id)));

router.get('/events', manage, handle((req) => service.pastEvents(ws(req), grantActorOf(req), String(req.query.event ?? ''))));
router.post('/test', manage, handle((req) => service.test(ws(req), grantActorOf(req), req.body ?? {})));
router.get('/runs', read, handle((req) => service.runs(ws(req), grantActorOf(req), req.query as Record<string, string>)));
router.post('/runs/:id/again', manage, handle((req) => service.runAgain(ws(req), grantActorOf(req), req.params.id)));

router.get('/', read, handle((req) => service.list(ws(req))));
router.post('/', manage, handle((req) => service.save(ws(req), grantActorOf(req), req.body ?? {}), 201));
router.get('/:id', read, handle((req) => service.get(ws(req), grantActorOf(req), req.params.id)));
router.put('/:id', manage, handle((req) => service.save(ws(req), grantActorOf(req), req.body ?? {}, req.params.id)));
router.post('/:id/enabled', manage, handle((req) => service.setEnabled(ws(req), grantActorOf(req), req.params.id, req.body?.enabled === true)));
router.delete('/:id', manage, handle((req) => service.remove(ws(req), grantActorOf(req), req.params.id)));

export const automationsRoutes = router;
