import { Router, type Request, type Response } from 'express';
import { requireAnyPermission } from '../../../middleware/requirePermission';
import { asyncHandler } from '../../../utils/asyncHandler';
import { TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';
import type { AuthPayload } from '../../../types/express';
import * as dep from './depreciation.service';

/** Fixed-asset accounting (AUT-212). Classes and runs touch the books, so they need accounting rights. */
const T = TASK_FLOW_PERMISSIONS.TASKFLOW;
const read = [T.ACCOUNTS.REPORT.READ, T.ACCOUNTS.JOURNAL.READ, T.ACCOUNTS.CHART.MANAGE, T.ASSETS.INVENTORY.LIST, T.ASSETS.INVENTORY.MANAGE];
const classesManage = [T.ACCOUNTS.CHART.MANAGE];
const capitaliseManage = [T.ACCOUNTS.JOURNAL.MANAGE, T.ACCOUNTS.CHART.MANAGE, T.ASSETS.INVENTORY.MANAGE];
const runsManage = [T.ACCOUNTS.JOURNAL.MANAGE];

type Req = Request & { user?: AuthPayload; activeOrganizationId?: string };
const ws = (req: Req) => req.activeOrganizationId;
const who = (req: Req) => String(req.user?.id ?? '');
const body = (req: Req) => (req.body ?? {}) as Record<string, unknown>;
const ok = (res: Response, data: unknown) => res.json({ success: true, data });
const route = (fn: (req: Req) => Promise<unknown>) => asyncHandler(async (req: Req, res: Response) => ok(res, await fn(req)));

const router = Router();
router.get('/classes', requireAnyPermission(read), route((req) => dep.listClasses(ws(req))));
router.post('/classes', requireAnyPermission(classesManage), route((req) => dep.saveClass(ws(req), body(req), who(req))));
router.patch('/classes/:id', requireAnyPermission(classesManage), route((req) => dep.saveClass(ws(req), body(req), who(req), req.params.id)));
router.delete('/classes/:id', requireAnyPermission(classesManage), route((req) => dep.deleteClass(ws(req), req.params.id, who(req))));

router.get('/uncapitalised', requireAnyPermission(read), route((req) => dep.uncapitalised(ws(req))));
router.post('/assets/:id/capitalise', requireAnyPermission(capitaliseManage), route((req) => dep.capitalise(ws(req), req.params.id, body(req), who(req))));

router.get('/runs', requireAnyPermission(read), route((req) => dep.listRuns(ws(req))));
router.get('/runs/:id', requireAnyPermission(read), route((req) => dep.getRun(ws(req), req.params.id)));
router.post('/runs', requireAnyPermission(runsManage), route((req) => dep.createRun(ws(req), body(req).period, who(req))));
router.post('/runs/:id/refresh', requireAnyPermission(runsManage), route((req) => dep.refreshRun(ws(req), req.params.id, who(req))));
router.post('/runs/:id/approve', requireAnyPermission(runsManage), route((req) => dep.approveRun(ws(req), req.params.id, who(req))));
router.post('/runs/:id/post', requireAnyPermission(runsManage), route((req) => dep.postRun(ws(req), req.params.id, who(req))));
router.delete('/runs/:id', requireAnyPermission(runsManage), route((req) => dep.deleteRun(ws(req), req.params.id, who(req))));

router.get('/register', requireAnyPermission(read), route((req) => dep.register(ws(req), req.query as Record<string, unknown>)));

export const depreciationRoutes = router;
