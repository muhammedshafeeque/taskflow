import { Router, type Request, type Response } from 'express';
import { authMiddleware } from '../../../middleware/auth.middleware';
import { requireAnyPermission } from '../../../middleware/requirePermission';
import { asyncHandler } from '../../../utils/asyncHandler';
import { ApiError } from '../../../utils/ApiError';
import type { AuthPayload } from '../../../types/express';
import { TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';
import * as cmdb from './cmdb.service';
import * as cmdbTickets from './cmdbTickets';

const A = TASK_FLOW_PERMISSIONS.TASKFLOW.ASSETS;
// Configuration items share the server permissions: the CMDB is where servers and everything they run live (AUT-207).
const read = [A.SERVER.LIST, A.SERVER.MANAGE, A.INVENTORY.LIST, A.DASHBOARD.READ];
const manage = [A.SERVER.MANAGE];

type Req = Request & { user?: AuthPayload; activeOrganizationId?: string };
const ws = (req: Req) => req.activeOrganizationId;
function uid(req: Req) {
  const id = req.user?.id;
  if (!id) throw new ApiError(401, 'Unauthorized');
  return id;
}

const router = Router();
router.use(authMiddleware);

router.get('/pickers', requireAnyPermission(read), asyncHandler(async (req: Req, res: Response) => {
  uid(req);
  res.json({ success: true, data: await cmdb.pickers(ws(req)) });
}));
router.get('/types', requireAnyPermission(read), asyncHandler(async (req: Req, res: Response) => {
  uid(req);
  res.json({ success: true, data: await cmdb.listTypes(ws(req)) });
}));
router.post('/types', requireAnyPermission(manage), asyncHandler(async (req: Req, res: Response) => {
  res.status(201).json({ success: true, data: await cmdb.createType(ws(req), req.body ?? {}, uid(req)) });
}));
router.patch('/types/:id', requireAnyPermission(manage), asyncHandler(async (req: Req, res: Response) => {
  uid(req);
  res.json({ success: true, data: await cmdb.updateType(ws(req), req.params.id, req.body ?? {}) });
}));
router.delete('/types/:id', requireAnyPermission(manage), asyncHandler(async (req: Req, res: Response) => {
  uid(req);
  res.json({ success: true, data: await cmdb.deleteType(ws(req), req.params.id) });
}));

router.get('/items', requireAnyPermission(read), asyncHandler(async (req: Req, res: Response) => {
  uid(req);
  res.json({ success: true, data: await cmdb.listCis(ws(req), req.query as Record<string, string>) });
}));
router.post('/items', requireAnyPermission(manage), asyncHandler(async (req: Req, res: Response) => {
  res.status(201).json({ success: true, data: await cmdb.createCi(ws(req), req.body ?? {}, uid(req)) });
}));
router.get('/items/:id', requireAnyPermission(read), asyncHandler(async (req: Req, res: Response) => {
  uid(req);
  res.json({ success: true, data: await cmdb.getCi(ws(req), req.params.id) });
}));
router.get('/items/:id/impact', requireAnyPermission(read), asyncHandler(async (req: Req, res: Response) => {
  uid(req);
  res.json({ success: true, data: await cmdb.getImpact(ws(req), req.params.id) });
}));
router.patch('/items/:id', requireAnyPermission(manage), asyncHandler(async (req: Req, res: Response) => {
  res.json({ success: true, data: await cmdb.updateCi(ws(req), req.params.id, req.body ?? {}, uid(req)) });
}));
router.delete('/items/:id', requireAnyPermission(manage), asyncHandler(async (req: Req, res: Response) => {
  uid(req);
  res.json({ success: true, data: await cmdb.deleteCi(ws(req), req.params.id) });
}));

// Tickets on an item or asset, with MTTR and MTBF; suggestions for the ticket form; grouping under an incident (AUT-208).
router.get('/items/:id/tickets', requireAnyPermission(read), asyncHandler(async (req: Req, res: Response) => {
  uid(req);
  res.json({ success: true, data: await cmdbTickets.itemTickets(ws(req), { ciId: req.params.id, days: String(req.query.days ?? '') }) });
}));
router.get('/asset-tickets/:assetId', requireAnyPermission(read), asyncHandler(async (req: Req, res: Response) => {
  uid(req);
  res.json({ success: true, data: await cmdbTickets.itemTickets(ws(req), { assetId: req.params.assetId, days: String(req.query.days ?? '') }) });
}));
router.post('/items/:id/major-incident', requireAnyPermission(manage), asyncHandler(async (req: Req, res: Response) => {
  const id = uid(req);
  res.json({ success: true, data: await cmdbTickets.raiseMajorIncident(ws(req), req.params.id, req.body ?? {}, { id, name: req.user?.name }) });
}));

router.post('/relations', requireAnyPermission(manage), asyncHandler(async (req: Req, res: Response) => {
  res.status(201).json({ success: true, data: await cmdb.addRelation(ws(req), req.body ?? {}, uid(req)) });
}));
router.delete('/relations/:id', requireAnyPermission(manage), asyncHandler(async (req: Req, res: Response) => {
  res.json({ success: true, data: await cmdb.removeRelation(ws(req), req.params.id, uid(req)) });
}));

export const cmdbRoutes = router;
