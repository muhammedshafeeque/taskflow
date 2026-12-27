import { Router, type Request, type Response } from 'express';
import { requireAnyPermission } from '../../../middleware/requirePermission';
import { asyncHandler } from '../../../utils/asyncHandler';
import { TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';
import type { AuthPayload } from '../../../types/express';
import * as lic from './licences.service';

/** Licence seats, entitlement rules, reclaim, renewal decisions and compliance (AUT-213). */
const A = TASK_FLOW_PERMISSIONS.TASKFLOW.ASSETS;
const read = [A.LICENSE.LIST, A.LICENSE.MANAGE, A.DASHBOARD.READ];
const manage = [A.LICENSE.MANAGE];

type Req = Request & { user?: AuthPayload; activeOrganizationId?: string };
const ws = (req: Req) => req.activeOrganizationId;
const who = (req: Req) => String(req.user?.id ?? '');
const body = (req: Req) => (req.body ?? {}) as Record<string, unknown>;
const route = (fn: (req: Req) => Promise<unknown>) => asyncHandler(async (req: Req, res: Response) => res.json({ success: true, data: await fn(req) }));

const router = Router();
router.get('/settings', requireAnyPermission(read), route((req) => lic.getSettings(ws(req))));
router.patch('/settings', requireAnyPermission(manage), route((req) => lic.updateSettings(ws(req), body(req), who(req))));

router.get('/licences/:id/seats', requireAnyPermission(read), route((req) => lic.seatHolders(ws(req), req.params.id)));
router.post('/licences/:id/seats', requireAnyPermission(manage), route((req) => lic.giveSeat(ws(req), req.params.id, body(req).userId, who(req))));
router.post('/licences/:id/seats/release', requireAnyPermission(manage), route((req) => lic.takeSeat(ws(req), req.params.id, body(req).userId, who(req))));
router.patch('/licences/:id/policy', requireAnyPermission(manage), route((req) => lic.updateLicencePolicy(ws(req), req.params.id, body(req), who(req))));
// A vendor's API or a script reports last use per person.
router.post('/licences/:id/usage', requireAnyPermission(manage), route((req) => lic.recordUsage(ws(req), req.params.id, body(req).usage, body(req).source, who(req))));
router.post('/licences/:id/decision', requireAnyPermission(manage), route((req) => lic.openDecisionNow(ws(req), req.params.id, who(req))));

router.get('/rules', requireAnyPermission(read), route((req) => lic.listRules(ws(req), req.query.licenseId as string | undefined)));
router.post('/rules', requireAnyPermission(manage), route((req) => lic.saveRule(ws(req), body(req), who(req))));
router.patch('/rules/:id', requireAnyPermission(manage), route((req) => lic.saveRule(ws(req), body(req), who(req), req.params.id)));
router.delete('/rules/:id', requireAnyPermission(manage), route((req) => lic.deleteRule(ws(req), req.params.id, who(req))));
router.post('/rules/apply', requireAnyPermission(manage), route((req) => lic.applyRulesToEveryone(ws(req), who(req))));

router.get('/reclaim', requireAnyPermission(read), route((req) => lic.reclaimSuggestions(ws(req))));
router.post('/reclaim/warn', requireAnyPermission(manage), route((req) => lic.warnReclaim(ws(req), String(body(req).licenseId ?? ''), body(req).userId, who(req))));
router.post('/reclaim/take', requireAnyPermission(manage), route((req) => lic.reclaimSeat(ws(req), String(body(req).licenseId ?? ''), body(req).userId, who(req))));

router.get('/decisions', requireAnyPermission(read), route((req) => lic.listDecisions(ws(req), { status: req.query.status as string | undefined })));
router.post('/decisions/:id', requireAnyPermission(manage), route((req) => lic.decide(ws(req), req.params.id, body(req), who(req))));
router.post('/decisions/:id/reopen', requireAnyPermission(manage), route((req) => lic.reopenDecision(ws(req), req.params.id, who(req))));

router.get('/compliance', requireAnyPermission(read), route((req) => lic.compliance(ws(req))));

export const licenceRoutes = router;
