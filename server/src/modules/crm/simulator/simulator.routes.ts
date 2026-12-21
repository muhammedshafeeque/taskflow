import { Router, type Request } from 'express';
import { requireAnyPermission, requirePermission } from '../../../middleware/requirePermission';
import { asyncHandler } from '../../../utils/asyncHandler';
import { TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';
import { userHasPermission } from '../../../shared/constants/legacyPermissionMap';
import { payAccessFor } from '../../hrms/payAccess';
import { requireWorkspaceId } from '../crmWorkspace';
import { simulateQuote, type SimInput } from './quoteSimulator';
import { getSimulatorSettings, saveSimulatorSettings, type SimulatorSettings } from './simulatorSettings';
import { listReservations, releaseQuoteTeam, reserveTeam } from './reservations';

type Req = Request & { activeOrganizationId?: string; user?: { id: string; permissions?: string[] } };
const T = TASK_FLOW_PERMISSIONS.TASKFLOW;
const Q = T.CRM.QUOTE;
const perms = (req: Req) => req.user?.permissions ?? [];
const seeCost = (req: Req) => payAccessFor(perms(req)).seeRate;

/** What contractors cost is for people who see costs, or who set it. */
function settingsFor(req: Req, s: SimulatorSettings) {
  if (seeCost(req) || userHasPermission(perms(req), T.CRM.SETTINGS.MANAGE)) return s;
  const { contractorHourlyCost: _cost, ...rest } = s;
  return rest;
}

export const simulatorRouter = Router();

simulatorRouter.post(
  '/quotes/simulate',
  requireAnyPermission([Q.CREATE, Q.UPDATE, Q.APPROVE_MARGIN]),
  asyncHandler(async (req: Req, res) => {
    res.json({ success: true, data: await simulateQuote(req.activeOrganizationId, (req.body ?? {}) as SimInput, { seeCost: seeCost(req) }) });
  })
);
simulatorRouter.get('/simulator-settings', requireAnyPermission([Q.CREATE, Q.UPDATE, Q.LIST, T.CRM.SETTINGS.MANAGE]), asyncHandler(async (req: Req, res) => {
  res.json({ success: true, data: settingsFor(req, await getSimulatorSettings(req.activeOrganizationId)) });
}));
simulatorRouter.put('/simulator-settings', requirePermission(T.CRM.SETTINGS.MANAGE), asyncHandler(async (req: Req, res) => {
  res.json({ success: true, data: settingsFor(req, await saveSimulatorSettings(req.activeOrganizationId, req.body ?? {}, req.user!.id)) });
}));
simulatorRouter.get('/quotes/:id/team', requireAnyPermission([Q.READ, Q.LIST]), asyncHandler(async (req: Req, res) => {
  res.json({ success: true, data: await listReservations(req.activeOrganizationId, req.params.id) });
}));
const MAY_RESERVE = [Q.RESERVE_TEAM, T.RESOURCES.ALLOCATION.MANAGE];
simulatorRouter.post('/quotes/:id/team', requireAnyPermission(MAY_RESERVE), asyncHandler(async (req: Req, res) => {
  res.status(201).json({ success: true, data: await reserveTeam(req.activeOrganizationId, req.params.id, req.user!.id, req.body ?? {}) });
}));
simulatorRouter.delete('/quotes/:id/team', requireAnyPermission(MAY_RESERVE), asyncHandler(async (req: Req, res) => {
  const orgId = requireWorkspaceId(req.activeOrganizationId);
  await listReservations(orgId, req.params.id);
  await releaseQuoteTeam(orgId, req.params.id, 'released by hand', req.user!.id);
  res.json({ success: true, data: await listReservations(orgId, req.params.id) });
}));
