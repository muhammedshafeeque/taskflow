import type { Request, Response } from 'express';
import * as desk from './desk.service';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';
import { Router } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import { paIngestLimiter } from '../../middleware/rateLimit';
import { requireAnyPermission, requirePermission } from '../../middleware/requirePermission';
import { requireTaskflowUser } from '../../middleware/requireTaskflowUser';
import { asyncHandler } from '../../utils/asyncHandler';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { requirePaInternalService } from '../../middleware/internalAuth';
import * as sd from './serviceDesk.controller';
import * as requestIngest from '../customer-portal/customer-request/customerRequestIngest.controller';
import * as ecoIngest from './paEcosystemIngest.controller';
import { getCsatReport, listTicketContacts } from './tickets.service';
import * as escalation from './escalation.service';
import { ServiceTicket } from './models/serviceTicket.model';
import { getProjectPermissionsForUser } from '../../middleware/requireProjectPermission';
import { PROJECT_PERMISSIONS } from '../../shared/constants/permissions';
import { ApiError } from '../../utils/ApiError';
import { autopilotRoutes } from './autopilot/autopilot.routes';
import * as mailboxes from './supportMailboxes.service';
import * as mailboxOAuth from './mailboxOAuth';
import { env } from '../../config/env';
import { slaDefaults } from './sla.service';

const T = TASK_FLOW_PERMISSIONS.TASKFLOW.SERVICE;
const router = Router();

router.get('/kb/portal', asyncHandler(sd.listKbPortal));

/**
 * WhatsApp PA (internal key, owner/system actor), before JWT auth. Client
 * chats use the scoped /api/internal/pa/client API instead.
 */
const ingestRouter = Router();
ingestRouter.use(paIngestLimiter, requirePaInternalService);
ingestRouter.get('/requests', asyncHandler(requestIngest.ingestListRequests));
ingestRouter.get('/requests/:id', asyncHandler(requestIngest.ingestGetRequest));
ingestRouter.post(
  '/requests/:id/approve',
  asyncHandler(requestIngest.ingestApproveRequest)
);
ingestRouter.post(
  '/requests/:id/reject',
  asyncHandler(requestIngest.ingestRejectRequest)
);
ingestRouter.get(
  '/service-tickets',
  asyncHandler(ecoIngest.ingestListServiceTicketsFiltered)
);
ingestRouter.patch(
  '/service-tickets/:id',
  asyncHandler(requestIngest.ingestUpdateServiceTicket)
);
ingestRouter.get('/customer-orgs', asyncHandler(ecoIngest.ingestListCustomerOrgs));
router.use('/ingest', ingestRouter);

// Microsoft 365 or Google sends the browser back here after the admin signs a support mailbox in (AUT-358). There is
// no app session on this request: the one-time state made when they pressed the button carries the workspace and user.
router.get('/mailboxes/oauth/:provider/callback', asyncHandler(async (req: Request, res: Response) => {
  const out = await mailboxOAuth.finishMailboxOAuth(req.params.provider, req.query.code, req.query.state).catch(() => ({ ok: false, message: 'The sign-in could not be finished. Try again.' }));
  const q = new URLSearchParams({ mailbox: out.ok ? 'connected' : 'failed', mailboxMessage: out.message });
  res.redirect(`${env.appUrl}/service/settings?${q.toString()}`);
}));

router.use(authMiddleware, requireTaskflowUser);

router.get('/dashboard', requirePermission(T.TICKET.LIST), asyncHandler(sd.getDashboard));

type DR = Request & { activeOrganizationId?: string; user?: { id: string; name?: string; permissions?: string[] } };
const canShared = (req: DR) => userHasPermission(req.user?.permissions ?? [], T.SETTINGS.MANAGE);
router.get('/settings', requireAnyPermission([T.SETTINGS.MANAGE, T.SLA.MANAGE, T.TICKET.LIST]), asyncHandler(async (req: DR, res: Response) => {
  res.json({ success: true, data: await desk.getServiceSettings(req.activeOrganizationId) });
}));
router.put('/settings', requirePermission(T.SETTINGS.MANAGE), asyncHandler(async (req: DR, res: Response) => {
  res.json({ success: true, data: await desk.updateServiceSettings(req.activeOrganizationId, req.body ?? {}) });
}));
// Support mailboxes that turn emails into tickets (AUT-250). Passwords go in, never come back.
router.get('/mailboxes', requireAnyPermission([T.MAILBOX.MANAGE, T.SETTINGS.MANAGE]), asyncHandler(async (req: DR, res: Response) => {
  res.json({ success: true, data: await mailboxes.listMailboxes(req.activeOrganizationId) });
}));
router.get('/mailboxes/oauth/providers', requireAnyPermission([T.MAILBOX.MANAGE, T.SETTINGS.MANAGE]), asyncHandler(async (_req: DR, res: Response) => {
  res.json({ success: true, data: mailboxOAuth.mailboxOAuthProviders() });
}));
router.post('/mailboxes/oauth/:provider/start', requirePermission(T.MAILBOX.MANAGE), asyncHandler(async (req: DR, res: Response) => {
  const url = await mailboxOAuth.startMailboxOAuth(req.activeOrganizationId, req.user!.id, req.params.provider, req.body?.mailboxId ? String(req.body.mailboxId) : undefined);
  res.json({ success: true, data: { url } });
}));
router.post('/mailboxes', requirePermission(T.MAILBOX.MANAGE), asyncHandler(async (req: DR, res: Response) => {
  res.json({ success: true, data: await mailboxes.saveMailbox(req.activeOrganizationId, req.user!.id, req.body ?? {}) });
}));
router.patch('/mailboxes/:id', requirePermission(T.MAILBOX.MANAGE), asyncHandler(async (req: DR, res: Response) => {
  res.json({ success: true, data: await mailboxes.saveMailbox(req.activeOrganizationId, req.user!.id, req.body ?? {}, String(req.params.id)) });
}));
router.delete('/mailboxes/:id', requirePermission(T.MAILBOX.MANAGE), asyncHandler(async (req: DR, res: Response) => {
  res.json({ success: true, data: await mailboxes.deleteMailbox(req.activeOrganizationId, req.user!.id, String(req.params.id)) });
}));
router.post('/mailboxes/:id/test', requirePermission(T.MAILBOX.MANAGE), asyncHandler(async (req: DR, res: Response) => {
  res.json({ success: true, data: await mailboxes.testMailbox(req.activeOrganizationId, String(req.params.id)) });
}));
router.post('/mailboxes/:id/check', requirePermission(T.MAILBOX.MANAGE), asyncHandler(async (req: DR, res: Response) => {
  res.json({ success: true, data: await mailboxes.checkMailboxNow(req.activeOrganizationId, String(req.params.id)) });
}));
router.get('/saved-replies', requireAnyPermission([T.TICKET.UPDATE, T.SETTINGS.MANAGE]), asyncHandler(async (req: DR, res: Response) => {
  res.json({ success: true, data: await desk.listSavedReplies(req.activeOrganizationId, req.user!.id) });
}));
router.post('/saved-replies', requireAnyPermission([T.TICKET.UPDATE, T.SETTINGS.MANAGE]), asyncHandler(async (req: DR, res: Response) => {
  res.json({ success: true, data: await desk.saveSavedReply(req.activeOrganizationId, req.body ?? {}, { id: req.user!.id, canManageShared: canShared(req) }) });
}));
router.patch('/saved-replies/:id', requireAnyPermission([T.TICKET.UPDATE, T.SETTINGS.MANAGE]), asyncHandler(async (req: DR, res: Response) => {
  res.json({ success: true, data: await desk.saveSavedReply(req.activeOrganizationId, req.body ?? {}, { id: req.user!.id, canManageShared: canShared(req) }, req.params.id) });
}));
router.delete('/saved-replies/:id', requireAnyPermission([T.TICKET.UPDATE, T.SETTINGS.MANAGE]), asyncHandler(async (req: DR, res: Response) => {
  res.json({ success: true, data: await desk.deleteSavedReply(req.activeOrganizationId, req.params.id, { id: req.user!.id, canManageShared: canShared(req) }) });
}));
router.get('/ticket-contacts', requireAnyPermission([T.TICKET.CREATE, T.TICKET.UPDATE]), asyncHandler(async (req: DR, res: Response) => {
  res.json({ success: true, data: await listTicketContacts(req.activeOrganizationId) });
}));
router.post('/tickets/:id/merge', requirePermission(T.TICKET.UPDATE), asyncHandler(async (req: DR, res: Response) => {
  res.json({ success: true, data: await desk.mergeTickets(req.activeOrganizationId, req.params.id, String(req.body?.intoId ?? ''), { id: req.user!.id, name: req.user?.name }) });
}));
// Support autopilot (AUT-112)
router.use(autopilotRoutes);
// Support levels and escalation (AUT-45)
router.get('/support-teams', requirePermission(T.SETTINGS.MANAGE), asyncHandler(async (req: DR, res: Response) => {
  res.json({ success: true, data: await escalation.listSupportTeams(req.activeOrganizationId) });
}));
router.post('/tickets/:id/escalate', requirePermission(T.TICKET.UPDATE), asyncHandler(async (req: DR, res: Response) => {
  res.json({ success: true, data: await escalation.escalateTicket(req.activeOrganizationId, req.params.id, req.body ?? {}, { id: req.user!.id, name: req.user?.name }) });
}));
/** Raising a defect creates (or links) a project issue, so the agent also needs that project's issue permission. */
router.post('/tickets/:id/escalate-defect', requirePermission(T.TICKET.UPDATE), asyncHandler(async (req: DR, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  let projectId = body.projectId ? String(body.projectId) : '';
  if (!projectId && /^[a-f0-9]{24}$/i.test(req.params.id)) {
    const t = await ServiceTicket.findOne({ _id: req.params.id, taskflowOrganizationId: req.activeOrganizationId }).select('projectId').lean();
    projectId = t?.projectId ? String(t.projectId) : '';
  }
  if (!/^[a-f0-9]{24}$/i.test(projectId)) throw new ApiError(400, 'Choose the project the defect belongs to');
  const perms = await getProjectPermissionsForUser(projectId, req.user!.id, req.user?.permissions, req.activeOrganizationId);
  const needed = body.issueKey ? PROJECT_PERMISSIONS.ISSUE.ISSUE.UPDATE : PROJECT_PERMISSIONS.ISSUE.ISSUE.CREATE;
  if (!userHasPermission(perms, needed)) {
    throw new ApiError(403, body.issueKey ? 'You cannot update issues in this project' : 'You cannot create issues in this project');
  }
  res.json({ success: true, data: await escalation.escalateDefect(req.activeOrganizationId, req.params.id, { ...body, projectId }, { id: req.user!.id, name: req.user?.name }) });
}));
router.get(
  '/reports/csat',
  requirePermission(T.TICKET.LIST),
  asyncHandler(async (req, res) => {
    const r = req as typeof req & { activeOrganizationId?: string };
    res.json({ success: true, data: await getCsatReport(r.activeOrganizationId, Number(req.query.days) || 90) });
  })
);
router.get('/tickets', requirePermission(T.TICKET.LIST), asyncHandler(sd.listTickets));
// Devices and configuration items to offer as the affected items on the ticket form (AUT-208).
router.get('/tickets/affected-suggestions', requireAnyPermission([T.TICKET.CREATE, T.TICKET.UPDATE]), asyncHandler(async (req: Request & { activeOrganizationId?: string; user?: { id?: string } }, res: Response) => {
  const { suggestAffected } = await import('../assets/cmdb/cmdbTickets');
  res.json({ success: true, data: await suggestAffected(req.activeOrganizationId, req.query as Record<string, string>) });
}));
router.post('/tickets', requirePermission(T.TICKET.CREATE), asyncHandler(sd.createTicket));
router.get('/tickets/:id', requirePermission(T.TICKET.READ), asyncHandler(sd.getTicket));
router.patch('/tickets/:id', requirePermission(T.TICKET.UPDATE), asyncHandler(sd.updateTicket));
router.post('/tickets/:id/comments', requirePermission(T.TICKET.UPDATE), asyncHandler(sd.addComment));
router.post('/tickets/:id/csat', requirePermission(T.TICKET.UPDATE), asyncHandler(sd.submitCsat));
router.post('/tickets/from-request/:requestId', requirePermission(T.TICKET.CREATE), asyncHandler(sd.createFromRequest));

// The targets a new policy starts from, kept on the server only (AUT-252).
router.get('/sla/defaults', requirePermission(T.SLA.MANAGE), (_req: Request, res: Response) => {
  res.json({ success: true, data: slaDefaults() });
});
router.get('/sla', requirePermission(T.SLA.MANAGE), asyncHandler(sd.listSla));
router.post('/sla', requirePermission(T.SLA.MANAGE), asyncHandler(sd.createSla));
router.patch('/sla/:id', requirePermission(T.SLA.MANAGE), asyncHandler(sd.updateSla));

router.get('/kb', requirePermission(T.KB.LIST), asyncHandler(sd.listKb));
router.get('/kb/search', requirePermission(T.KB.READ), asyncHandler(sd.searchKb));
router.post('/kb', requirePermission(T.KB.CREATE), asyncHandler(sd.createKb));
router.patch('/kb/:id', requirePermission(T.KB.UPDATE), asyncHandler(sd.updateKb));

export const serviceDeskRoutes = router;
