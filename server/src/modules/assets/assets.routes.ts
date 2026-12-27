import { Router } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requireAnyPermission } from '../../middleware/requirePermission';
import { asyncHandler } from '../../utils/asyncHandler';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import * as ctrl from './assets.controller';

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
router.use(authMiddleware);

router.get('/dashboard', requireAnyPermission(readAny), asyncHandler(ctrl.getDashboard));

// Tag format (AUT-203).
router.get('/settings', requireAnyPermission([...invList, ...invManage]), asyncHandler(ctrl.getSettings));
router.put('/settings', requireAnyPermission(invManage), asyncHandler(ctrl.updateSettings));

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

export const assetsRoutes = router;
