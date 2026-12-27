import { Router, type Request, type Response } from 'express';
import { requireAnyPermission } from '../../../middleware/requirePermission';
import { asyncHandler } from '../../../utils/asyncHandler';
import { TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';
import type { AuthPayload } from '../../../types/express';
import * as life from './lifecycle.service';

/** Device lifecycle for IT (AUT-211): requests, handovers, repairs, disposals, stock-takes and label lookups. */
const A = TASK_FLOW_PERMISSIONS.TASKFLOW.ASSETS;
const invList = [A.INVENTORY.LIST, A.SERVER.LIST, A.WARRANTY.READ, A.DASHBOARD.READ];
const invManage = [A.INVENTORY.MANAGE, A.SERVER.MANAGE, A.WARRANTY.MANAGE];

type Req = Request & { user?: AuthPayload; activeOrganizationId?: string };
const ws = (req: Req) => req.activeOrganizationId;
const who = (req: Req) => String(req.user?.id ?? '');
const ok = (res: Response, data: unknown) => res.json({ success: true, data });
const body = (req: Req) => (req.body ?? {}) as Record<string, unknown>;

const router = Router();
const get = (path: string, perms: string[], fn: (req: Req) => Promise<unknown>) =>
  router.get(path, requireAnyPermission(perms), asyncHandler(async (req: Req, res: Response) => ok(res, await fn(req))));
const post = (path: string, perms: string[], fn: (req: Req) => Promise<unknown>) =>
  router.post(path, requireAnyPermission(perms), asyncHandler(async (req: Req, res: Response) => ok(res, await fn(req))));

get('/settings', invList, (req) => life.getSettings(ws(req)));
router.patch('/settings', requireAnyPermission(invManage), asyncHandler(async (req: Req, res: Response) => ok(res, await life.updateSettings(ws(req), body(req), who(req)))));

get('/requests', invList, (req) => life.listRequests(ws(req), { status: req.query.status as string | undefined }));
get('/requests/:id', invList, (req) => life.getRequest(ws(req), req.params.id));
post('/requests/:id/fulfil', invManage, (req) => life.fulfilFromStock(ws(req), req.params.id, body(req), who(req)));
post('/requests/:id/order', invManage, (req) => life.orderForRequest(ws(req), req.params.id, body(req), who(req)));
post('/requests/:id/cancel', invManage, (req) => life.cancelRequest(ws(req), req.params.id, who(req), { ownOnly: false }));

get('/handovers', invList, (req) => life.listHandovers(ws(req), req.query as Record<string, string>));
post('/assets/:id/check-out', invManage, (req) => life.checkOut(ws(req), req.params.id, body(req), who(req)));
post('/assets/:id/check-in', invManage, (req) => life.checkIn(ws(req), req.params.id, body(req), who(req)));
get('/assets/:id/history', invList, (req) => life.assetHistory(ws(req), req.params.id));
get('/tag/:tag', invList, (req) => life.findByTag(ws(req), req.params.tag));

get('/repairs', invList, (req) => life.listRepairs(ws(req), { status: req.query.status as string | undefined }));
post('/assets/:id/repair', invManage, (req) => life.startRepair(ws(req), req.params.id, body(req), who(req)));
post('/repairs/:id/close', invManage, (req) => life.closeRepair(ws(req), req.params.id, body(req), who(req)));

get('/disposals', invList, (req) => life.listDisposals(ws(req), { status: req.query.status as string | undefined }));
post('/assets/:id/dispose', invManage, (req) => life.requestDisposal(ws(req), req.params.id, body(req), who(req)));
post('/assets/:id/disposal-decision', invManage, (req) => life.decideDisposal(ws(req), req.params.id, body(req).decision, body(req).note, who(req)));

get('/stock-takes', invList, (req) => life.listStockTakes(ws(req)));
get('/stock-takes/:id', invList, (req) => life.getStockTake(ws(req), req.params.id));
post('/stock-takes', invManage, (req) => life.startStockTake(ws(req), body(req), who(req)));
post('/stock-takes/:id/scan', invManage, (req) => life.recordScan(ws(req), req.params.id, body(req).tag, who(req)));
post('/stock-takes/:id/close', invManage, (req) => life.closeStockTake(ws(req), req.params.id, who(req)));

export const lifecycleRoutes = router;
