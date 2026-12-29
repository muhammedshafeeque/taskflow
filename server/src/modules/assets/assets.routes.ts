import { Router } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requireAnyPermission } from '../../middleware/requirePermission';
import { asyncHandler } from '../../utils/asyncHandler';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import * as ctrl from './assets.controller';
import { cmdbRoutes } from './cmdb/cmdb.routes';
import { lifecycleRoutes } from './lifecycle/lifecycle.routes';
import { depreciationRoutes } from './depreciation/depreciation.routes';
import { licenceRoutes } from './licences/licences.routes';
import * as discovery from './discovery/discovery.service';
import { discoveryLimiter } from '../../middleware/rateLimit';
import { requireWorkspaceId } from '../crm/crmWorkspace';
import type { Request, Response } from 'express';
import type { AuthPayload } from '../../types/express';

const A = TASK_FLOW_PERMISSIONS.TASKFLOW.ASSETS;

const readAny = [
  A.DASHBOARD.READ,
  A.INVENTORY.LIST,
  A.LICENSE.LIST,
  A.SERVER.LIST,
  A.WARRANTY.READ,
];
const invList = [A.INVENTORY.LIST, A.SERVER.LIST, A.WARRANTY.READ, A.DASHBOARD.READ];
const invManage = [A.INVENTORY.MANAGE, A.SERVER.MANAGE, A.WARRANTY.MANAGE];
const licList = [A.LICENSE.LIST, A.DASHBOARD.READ];
const licManage = [A.LICENSE.MANAGE];

const router = Router();
// Configuration items, their types, relations and impact (AUT-207).
router.use('/cmdb', cmdbRoutes);
// Device reports from discovery agents and API feeds, authenticated by a workspace discovery key (AUT-210).
router.post('/discovery/report', discoveryLimiter, asyncHandler(async (req: Request, res: Response) => {
  res.json({ success: true, data: await discovery.ingestReport(req.headers['x-discovery-key'], req.body) });
}));
router.use(authMiddleware);
// Device requests, handovers, repairs, disposal and stock-takes (AUT-211).
router.use('/lifecycle', lifecycleRoutes);
// Asset classes, monthly depreciation and the fixed-asset register (AUT-212).
router.use('/depreciation', depreciationRoutes);
// Licence seats, rules, reclaim, renewal decisions and compliance (AUT-213).
router.use('/licence-management', licenceRoutes);

router.get('/dashboard', requireAnyPermission(readAny), asyncHandler(ctrl.getDashboard));

// Tag format (AUT-203).
router.get('/settings', requireAnyPermission([...invList, ...invManage]), asyncHandler(ctrl.getSettings));
router.put('/settings', requireAnyPermission(invManage), asyncHandler(ctrl.updateSettings));

// Installed software and end of support (AUT-272): the product list for the picker, and the warning window.
router.get('/software/catalog', requireAnyPermission(invList), asyncHandler(async (req: Req, res: Response) => {
  const { softwareCatalog } = await import('./software');
  res.json({ success: true, data: softwareCatalog(req.query.q) });
}));
router.get('/software/settings', requireAnyPermission(invList), asyncHandler(async (req: Req, res: Response) => {
  const { softwareSoonDays } = await import('./software');
  res.json({ success: true, data: { soonDays: await softwareSoonDays(requireWorkspaceId(req.activeOrganizationId)) } });
}));
router.put('/software/settings', requireAnyPermission(invManage), asyncHandler(async (req: Req, res: Response) => {
  const { setSoftwareSoonDays } = await import('./software');
  res.json({ success: true, data: await setSoftwareSoonDays(requireWorkspaceId(req.activeOrganizationId), req.body?.soonDays) });
}));
router.get('/owner-teams', requireAnyPermission(invList), asyncHandler(ctrl.listOwnerTeams));
router.get('/assets', requireAnyPermission(invList), asyncHandler(ctrl.listAssets));
router.post('/assets', requireAnyPermission(invManage), asyncHandler(ctrl.createAsset));
router.get('/assets/:id', requireAnyPermission(invList), asyncHandler(ctrl.getAsset));
router.patch('/assets/:id', requireAnyPermission(invManage), asyncHandler(ctrl.updateAsset));
// Check-out, check-in, retire and dispose, each recorded in the asset's history (AUT-205).
router.post('/assets/:id/check-out', requireAnyPermission(invManage), asyncHandler(ctrl.checkOutAsset));
router.post('/assets/:id/check-in', requireAnyPermission(invManage), asyncHandler(ctrl.checkInAsset));
router.post('/assets/:id/retire', requireAnyPermission(invManage), asyncHandler(ctrl.retireAsset));
router.post('/assets/:id/restore', requireAnyPermission(invManage), asyncHandler(ctrl.restoreAsset));
router.delete('/assets/:id', requireAnyPermission(invManage), asyncHandler(ctrl.deleteAsset));
router.get('/people/:userId/history', requireAnyPermission(invList), asyncHandler(ctrl.personAssetHistory));

router.get('/licenses', requireAnyPermission(licList), asyncHandler(ctrl.listLicenses));
router.post('/licenses', requireAnyPermission(licManage), asyncHandler(ctrl.createLicense));
router.patch('/licenses/:id', requireAnyPermission(licManage), asyncHandler(ctrl.updateLicense));
// Seats are given and taken back per person (AUT-204).
router.post('/licenses/:id/seats', requireAnyPermission(licManage), asyncHandler(ctrl.assignSeat));
router.delete('/licenses/:id/seats/:userId', requireAnyPermission(licManage), asyncHandler(ctrl.releaseSeat));
router.delete('/licenses/:id', requireAnyPermission(licManage), asyncHandler(ctrl.deleteLicense));

// Keeping the inventory current: CSV import, discovery keys, the review queue, stale devices and licence compliance (AUT-210).
type Req = Request & { user?: AuthPayload; activeOrganizationId?: string };
const who = (req: Req) => String(req.user?.id ?? '');
router.get('/import/template', requireAnyPermission(invList), asyncHandler(async (req: Req, res: Response) => {
  const csv = await discovery.importTemplate(req.activeOrganizationId, String(req.query.target ?? 'asset'), String(req.query.typeKey ?? ''));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${req.query.target === 'ci' ? `items-${String(req.query.typeKey ?? '').replace(/[^a-z0-9_]/gi, '')}` : 'assets'}-template.csv"`);
  res.send(csv);
}));
router.post('/import/preview', requireAnyPermission(invManage), asyncHandler(async (req: Req, res: Response) => {
  res.json({ success: true, data: await discovery.previewImport(req.activeOrganizationId, req.body ?? {}) });
}));
router.post('/import/commit', requireAnyPermission(invManage), asyncHandler(async (req: Req, res: Response) => {
  res.json({ success: true, data: await discovery.commitImport(req.activeOrganizationId, req.body ?? {}, who(req)) });
}));
router.get('/discovery/keys', requireAnyPermission(invManage), asyncHandler(async (req: Req, res: Response) => {
  res.json({ success: true, data: await discovery.listKeys(req.activeOrganizationId) });
}));
router.post('/discovery/keys', requireAnyPermission(invManage), asyncHandler(async (req: Req, res: Response) => {
  res.status(201).json({ success: true, data: await discovery.createKey(req.activeOrganizationId, req.body?.name, who(req)) });
}));
router.delete('/discovery/keys/:id', requireAnyPermission(invManage), asyncHandler(async (req: Req, res: Response) => {
  res.json({ success: true, data: await discovery.revokeKey(req.activeOrganizationId, req.params.id, who(req)) });
}));
router.get('/discovery/queue', requireAnyPermission(invList), asyncHandler(async (req: Req, res: Response) => {
  res.json({ success: true, data: await discovery.listQueue(req.activeOrganizationId, String(req.query.status ?? 'open')) });
}));
router.post('/discovery/queue/:id/accept', requireAnyPermission(invManage), asyncHandler(async (req: Req, res: Response) => {
  res.json({ success: true, data: await discovery.acceptItem(req.activeOrganizationId, req.params.id, req.body ?? {}, who(req)) });
}));
router.post('/discovery/queue/:id/dismiss', requireAnyPermission(invManage), asyncHandler(async (req: Req, res: Response) => {
  res.json({ success: true, data: await discovery.dismissItem(req.activeOrganizationId, req.params.id, req.body?.note, who(req)) });
}));
router.get('/discovery/stale', requireAnyPermission(invList), asyncHandler(async (req: Req, res: Response) => {
  res.json({ success: true, data: await discovery.staleAssets(req.activeOrganizationId) });
}));
router.get('/discovery/settings', requireAnyPermission(invList), asyncHandler(async (req: Req, res: Response) => {
  res.json({ success: true, data: await discovery.getSettings(req.activeOrganizationId) });
}));
router.patch('/discovery/settings', requireAnyPermission(invManage), asyncHandler(async (req: Req, res: Response) => {
  res.json({ success: true, data: await discovery.updateSettings(req.activeOrganizationId, req.body ?? {}) });
}));
router.get('/discovery/license-compliance', requireAnyPermission([...licList, ...invList]), asyncHandler(async (req: Req, res: Response) => {
  res.json({ success: true, data: await discovery.licenseCompliance(req.activeOrganizationId) });
}));

export const assetsRoutes = router;
