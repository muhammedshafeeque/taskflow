import { Router, type Request } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requireAnyPermission, requirePermission } from '../../middleware/requirePermission';
import { asyncHandler } from '../../utils/asyncHandler';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import * as ctrl from './core.controller';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { grantActorOf } from '../auth/grantGuard';
import { getPlatformSettings, updatePlatformSettings } from '../platformSettings/platformSettings.service';
import { loadStandardCurrencies } from './core.service';
import { accessProfile, explainAccess } from '../auth/accessExplain.service';
import { setupStatus } from './setupRegistry';
import { recentFailedSignIns, securityOverview } from './security.service';
import * as sso from '../auth/sso/sso.service';
import { ApiError } from '../../utils/ApiError';

const C = TASK_FLOW_PERMISSIONS.TASKFLOW.CORE;

const companyRead = [C.COMPANY.READ, C.COMPANY.UPDATE];
const companyUpdate = [C.COMPANY.UPDATE];
const currencyRead = [C.CURRENCY.READ, C.CURRENCY.MANAGE, C.COMPANY.READ];
const currencyManage = [C.CURRENCY.MANAGE];
const rateRead = [C.EXCHANGE_RATE.READ, C.EXCHANGE_RATE.MANAGE, C.COMPANY.READ];
const rateManage = [C.EXCHANGE_RATE.MANAGE];
const modulesManage = [C.MODULES.MANAGE];

const router = Router();
router.use(authMiddleware);

router.get('/modules', asyncHandler(ctrl.getPlatformModules));
router.get('/preferences', asyncHandler(async (_req, res) => {
  res.json({ success: true, data: await getPlatformSettings() });
}));
router.patch(
  '/preferences',
  requireAnyPermission([TASK_FLOW_PERMISSIONS.TASKFLOW.PLATFORM.SETTINGS.MANAGE]),
  asyncHandler(async (req, res) => {
    res.json({ success: true, data: await updatePlatformSettings(req.body ?? {}, grantActorOf(req)) });
  })
);
/** Core → Security: workspace 2FA policy and who has set it up. Changed through PATCH /preferences. */
router.get(
  '/security',
  requireAnyPermission([TASK_FLOW_PERMISSIONS.TASKFLOW.PLATFORM.SETTINGS.MANAGE]),
  asyncHandler(async (req, res) => {
    const orgId = (req as typeof req & { activeOrganizationId?: string }).activeOrganizationId;
    res.json({ success: true, data: await securityOverview(orgId) });
  })
);
/** The workspace's own single sign-on and SCIM provisioning (AUT-177). */
const ssoManage = requireAnyPermission([TASK_FLOW_PERMISSIONS.TASKFLOW.PLATFORM.SETTINGS.MANAGE]);
const wsOf = (req: unknown) => {
  const id = (req as { activeOrganizationId?: string }).activeOrganizationId;
  if (!id) throw new ApiError(400, 'Choose a workspace first');
  return id;
};
router.get('/sso/connections', ssoManage, asyncHandler(async (req, res) => {
  res.json({ success: true, data: await sso.listConnections(wsOf(req)) });
}));
router.post('/sso/connections', ssoManage, asyncHandler(async (req, res) => {
  res.status(201).json({ success: true, data: await sso.createConnection(wsOf(req), req.body ?? {}, grantActorOf(req)) });
}));
router.patch('/sso/connections/:id', ssoManage, asyncHandler(async (req, res) => {
  res.json({ success: true, data: await sso.updateConnection(wsOf(req), req.params.id, req.body ?? {}, grantActorOf(req)) });
}));
router.delete('/sso/connections/:id', ssoManage, asyncHandler(async (req, res) => {
  res.json({ success: true, data: await sso.deleteConnection(wsOf(req), req.params.id, grantActorOf(req)) });
}));
router.post('/sso/connections/:id/scim-token', ssoManage, asyncHandler(async (req, res) => {
  res.json({ success: true, data: await sso.rotateScimToken(wsOf(req), req.params.id, grantActorOf(req)) });
}));
/** Recent failed sign-ins of this workspace's people (AUT-178). */
router.get(
  '/security/failed-sign-ins',
  requireAnyPermission([TASK_FLOW_PERMISSIONS.TASKFLOW.PLATFORM.SETTINGS.MANAGE]),
  asyncHandler(async (req, res) => {
    const orgId = (req as typeof req & { activeOrganizationId?: string }).activeOrganizationId;
    res.json({ success: true, data: await recentFailedSignIns(orgId, Number(req.query.days) || 7) });
  })
);
/** Why someone can or can't do something (AUT-98): people of this workspace only, for those who may see users and roles. */
const accessReaders = [requirePermission(TASK_FLOW_PERMISSIONS.AUTH.USER.READ), requireAnyPermission([TASK_FLOW_PERMISSIONS.AUTH.ROLE.READ, TASK_FLOW_PERMISSIONS.AUTH.ROLE.MANAGE_ALL])];
const viewerOf = (req: Request) => ({ orgId: req.activeOrganizationId, userId: req.user!.id, permissions: req.user!.permissions ?? [] });
router.get('/access/explain', ...accessReaders, asyncHandler(async (req, res) => {
  res.json({ success: true, data: await explainAccess(viewerOf(req), req.query) });
}));
router.get('/access/profile', ...accessReaders, asyncHandler(async (req, res) => {
  res.json({ success: true, data: await accessProfile(viewerOf(req), req.query) });
}));
/** Settings still missing (AUT-97). Everyone may ask; they get only the checks they could fix. */
router.get('/setup-status', asyncHandler(async (req, res) => {
  const { activeOrganizationId: orgId, user } = req as typeof req & { activeOrganizationId?: string; user?: { permissions?: string[] } };
  res.json({ success: true, data: orgId ? await setupStatus(orgId, user?.permissions ?? []) : { items: [], open: 0 } });
}));
/** Lightweight people picker for forms: active members of the current workspace. */
router.get('/people', asyncHandler(async (req, res) => {
  const orgId = (req as typeof req & { activeOrganizationId?: string }).activeOrganizationId;
  if (!orgId) return void res.json({ success: true, data: [] });
  const members = await OrganizationMember.find({ organization: orgId, status: 'active' }).populate('user', 'name email enabled isServiceAccount').lean();
  const data = members
    .map((m) => m.user as unknown as { _id: unknown; name?: string; email?: string; enabled?: boolean; isServiceAccount?: boolean } | null)
    .filter((u) => u && u.enabled !== false && !u.isServiceAccount)
    .map((u) => ({ _id: String(u!._id), name: u!.name ?? u!.email, email: u!.email }))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
  res.json({ success: true, data });
}));
router.patch('/modules', requireAnyPermission(modulesManage), asyncHandler(ctrl.updatePlatformModules));

router.get('/company', requireAnyPermission(companyRead), asyncHandler(ctrl.getCompany));
router.patch('/company', requireAnyPermission(companyUpdate), asyncHandler(ctrl.updateCompany));

router.get('/currencies', requireAnyPermission(currencyRead), asyncHandler(ctrl.listCurrencies));
router.get('/countries', requireAnyPermission(currencyRead), asyncHandler(ctrl.listCountries));
router.post('/currencies/load-standard', requireAnyPermission(currencyManage), asyncHandler(async (_req, res) => {
  res.json({ success: true, data: await loadStandardCurrencies() });
}));
router.patch(
  '/currencies/:code',
  requireAnyPermission(currencyManage),
  asyncHandler(ctrl.setCurrencyActive)
);

router.get('/exchange-rates', requireAnyPermission(rateRead), asyncHandler(ctrl.listExchangeRates));
router.post(
  '/exchange-rates/sync',
  requireAnyPermission(rateManage),
  asyncHandler(ctrl.syncExchangeRates)
);
router.put(
  '/exchange-rates/:code',
  requireAnyPermission(rateManage),
  asyncHandler(ctrl.setExchangeRate)
);
router.delete(
  '/exchange-rates/record/:id',
  requireAnyPermission(rateManage),
  asyncHandler(ctrl.deleteExchangeRate)
);
router.get(
  '/exchange-rates/:code/history',
  requireAnyPermission(rateRead),
  asyncHandler(ctrl.getExchangeRateHistory)
);

export const coreRoutes = router;
