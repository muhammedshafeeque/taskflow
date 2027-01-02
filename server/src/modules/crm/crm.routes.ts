import { listPortalUsers } from './contacts/contacts.service';
import { describeBody } from '../../middleware/validate';
import { crmBodies } from '../../shared/routeBodies';
import { Router } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import { paIngestLimiter } from '../../middleware/rateLimit';
import { requirePaInternalService } from '../../middleware/internalAuth';
import { requirePermission, requireAnyPermission } from '../../middleware/requirePermission';
import { requireTaskflowUser } from '../../middleware/requireTaskflowUser';
import { asyncHandler } from '../../utils/asyncHandler';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import * as crm from './crm.controller';
import { buildQuotePdf, getQuoteTemplate, previewQuotePdf, saveQuoteTemplate } from './quotes/quotePdf';
import { sendPdf } from '../billing/pdf/pdf.routes';
import { requireWorkspaceId, toOrgOid } from './crmWorkspace';
import { logAudit } from '../auditLogs/logAudit';
import { handoverRouter } from './handover/handover.routes';
import { simulatorRouter } from './simulator/simulator.routes';
import { copilotRouter } from './copilot/copilot.routes';

const P = TASK_FLOW_PERMISSIONS.TASKFLOW.CRM;
const router = Router();

/** WhatsApp PA (internal key, owner/system actor) — before JWT auth. */
router.post('/ingest/whatsapp-lead', paIngestLimiter, requirePaInternalService, asyncHandler(crm.ingestWhatsappLead));
router.patch(
  '/ingest/whatsapp-lead/:id',
  paIngestLimiter,
  requirePaInternalService,
  asyncHandler(crm.ingestWhatsappLeadUpdate)
);
router.get('/ingest/projects', paIngestLimiter, requirePaInternalService, asyncHandler(crm.ingestListProjects));

router.use(authMiddleware);
router.use(requireTaskflowUser);

// Sales-to-delivery handover (AUT-41).
router.use(handoverRouter);
// Quote simulator and reserved teams (AUT-107).
router.use(simulatorRouter);
// Sales copilot: learned lead score, deal risks, next best action, writing help (AUT-114).
router.use(copilotRouter);

router.get('/dashboard', requirePermission(P.REPORT.READ), asyncHandler(crm.getDashboard));
router.get('/executive-metrics', requirePermission(P.REPORT.READ), asyncHandler(crm.getExecutiveMetrics));

router.get('/accounts', requirePermission(P.ACCOUNT.LIST), asyncHandler(crm.listAccounts));
router.get('/accounts/:id', requirePermission(P.ACCOUNT.READ), asyncHandler(crm.getAccount));
router.get('/accounts/:id/360', requirePermission(P.ACCOUNT.READ), asyncHandler(crm.getAccount360));
router.post('/accounts', requirePermission(P.ACCOUNT.CREATE), describeBody(crmBodies.createAccount), asyncHandler(crm.createAccount));
router.patch('/accounts/:id', requirePermission(P.ACCOUNT.UPDATE), describeBody(crmBodies.updateAccount), asyncHandler(crm.updateAccount));
router.delete('/accounts/:id', requirePermission(P.ACCOUNT.DELETE), asyncHandler(crm.deleteAccount));
router.post('/accounts/:id/pause-work', requirePermission(P.ACCOUNT.UPDATE), asyncHandler(crm.pauseWork));
router.post('/accounts/:id/resume-work', requirePermission(P.ACCOUNT.UPDATE), asyncHandler(crm.resumeWork));
router.post('/accounts/:id/link-project', requirePermission(P.ACCOUNT.UPDATE), asyncHandler(crm.linkProject));

router.get(
  '/customer-orgs',
  requireAnyPermission([P.LEAD.LIST, P.DEAL.LIST, P.CONTACT.LIST, P.QUOTE.LIST, P.CONTRACT.LIST]),
  asyncHandler(crm.listCustomerOrgs)
);
router.get('/contacts', requirePermission(P.CONTACT.LIST), asyncHandler(crm.listContacts));
router.get('/contacts/portal-users', requirePermission(P.CONTACT.UPDATE), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await listPortalUsers((req as { activeOrganizationId?: string }).activeOrganizationId) });
}));
router.post('/contacts', requirePermission(P.CONTACT.CREATE), describeBody(crmBodies.createContact), asyncHandler(crm.createContact));
router.patch('/contacts/:id', requirePermission(P.CONTACT.UPDATE), describeBody(crmBodies.updateContact), asyncHandler(crm.updateContact));
router.delete('/contacts/:id', requirePermission(P.CONTACT.DELETE), asyncHandler(crm.deleteContact));

router.get('/activities', requirePermission(P.ACTIVITY.LIST), asyncHandler(crm.listActivities));
router.post('/activities', requirePermission(P.ACTIVITY.CREATE), asyncHandler(crm.createActivity));
router.patch('/activities/:id', requirePermission(P.ACTIVITY.UPDATE), asyncHandler(crm.updateActivity));
router.post('/activities/:id/complete', requirePermission(P.ACTIVITY.UPDATE), asyncHandler(crm.completeActivity));
router.delete('/activities/:id', requirePermission(P.ACTIVITY.DELETE), asyncHandler(crm.deleteActivity));

router.get('/leads', requirePermission(P.LEAD.LIST), asyncHandler(crm.listLeads));
router.get('/leads/stats', requirePermission(P.LEAD.LIST), asyncHandler(crm.getLeadStats));
router.post('/leads', requirePermission(P.LEAD.CREATE), describeBody(crmBodies.createLead), asyncHandler(crm.createLead));
router.post(
  '/leads/duplicates',
  requireAnyPermission([P.LEAD.CREATE, P.LEAD.UPDATE, P.LEAD.LIST]),
  asyncHandler(crm.checkLeadDuplicates)
);
router.get('/leads/:id/duplicates', requireAnyPermission([P.LEAD.READ, P.LEAD.LIST]), asyncHandler(crm.getLeadDuplicates));
router.post('/leads/:id/merge', requirePermission(P.LEAD.UPDATE, P.LEAD.DELETE), asyncHandler(crm.mergeLead));
router.get('/leads/:id', requireAnyPermission([P.LEAD.READ, P.LEAD.LIST]), asyncHandler(crm.getLead));
router.patch('/leads/:id', requirePermission(P.LEAD.UPDATE), describeBody(crmBodies.updateLead), asyncHandler(crm.updateLead));
router.delete('/leads/:id', requirePermission(P.LEAD.DELETE), asyncHandler(crm.deleteLead));
router.post('/leads/:id/convert', requirePermission(P.LEAD.CONVERT), asyncHandler(crm.convertLead));

// No screen calls this: the CRM dashboard shows the same forecast. It stays because the WhatsApp assistant and MCP read it (AUT-445).
router.get('/deals/forecast', requirePermission(P.REPORT.READ), asyncHandler(crm.getForecast));
router.get('/deals', requirePermission(P.DEAL.LIST), asyncHandler(crm.listDeals));
router.post('/deals', requirePermission(P.DEAL.CREATE), describeBody(crmBodies.createDeal), asyncHandler(crm.createDeal));
router.get('/deals/:id', requireAnyPermission([P.DEAL.READ, P.DEAL.LIST]), asyncHandler(crm.getDeal));
router.patch('/deals/:id', requirePermission(P.DEAL.UPDATE), describeBody(crmBodies.updateDeal), asyncHandler(crm.updateDeal));
router.delete('/deals/:id', requirePermission(P.DEAL.DELETE), asyncHandler(crm.deleteDeal));
router.post('/deals/:id/move-stage', requirePermission(P.DEAL.UPDATE), asyncHandler(crm.moveDealStage));
// Creating the delivery project also needs the project create permission (AUT-30).
router.post(
  '/deals/:id/create-project',
  requirePermission(P.DEAL.UPDATE, TASK_FLOW_PERMISSIONS.PROJECT.PROJECT.CREATE),
  asyncHandler(crm.createProjectFromDeal)
);

router.get('/pipelines', requirePermission(P.DEAL.LIST), asyncHandler(crm.listPipelines));
router.post('/pipelines', requirePermission(P.SETTINGS.MANAGE), asyncHandler(crm.createPipeline));
router.patch('/pipelines/:id', requirePermission(P.SETTINGS.MANAGE), asyncHandler(crm.updatePipeline));
router.delete('/pipelines/:id', requirePermission(P.SETTINGS.MANAGE), asyncHandler(crm.deletePipeline));

// Quotation discount limits (AUT-31): anyone working on quotes can see them and their own limit.
router.get(
  '/discount-policy',
  requireAnyPermission([P.QUOTE.LIST, P.QUOTE.CREATE, P.QUOTE.UPDATE, P.SETTINGS.MANAGE]),
  asyncHandler(crm.getDiscountPolicyHandler)
);
router.put('/discount-policy', requirePermission(P.SETTINGS.MANAGE), asyncHandler(crm.updateDiscountPolicyHandler));
router.get('/quotes', requirePermission(P.QUOTE.LIST), asyncHandler(crm.listQuotes));
router.get('/quotes/:id/response-link', requirePermission(P.QUOTE.UPDATE), asyncHandler(crm.getQuoteResponseLink));
router.post('/quotes/:id/handoff/retry', requirePermission(P.QUOTE.UPDATE), asyncHandler(crm.retryQuoteHandoff));
// Stage rules (AUT-32): readable by anyone working leads or deals, changed by CRM settings managers.
// Sales targets (AUT-48): reading follows the CRM scope; "mine" is open to anyone, for My work.
router.get('/targets/mine', asyncHandler(crm.myTargetsHandler));
router.get('/targets', requireAnyPermission([P.LEAD.LIST, P.DEAL.LIST, P.REPORT.READ, P.TARGET.MANAGE]), asyncHandler(crm.listTargetsHandler));
router.post('/targets', requirePermission(P.TARGET.MANAGE), asyncHandler(crm.createTargetHandler));
router.patch('/targets/:id', requirePermission(P.TARGET.MANAGE), asyncHandler(crm.updateTargetHandler));
router.delete('/targets/:id', requirePermission(P.TARGET.MANAGE), asyncHandler(crm.deleteTargetHandler));
// Sales territories (AUT-47): anyone who lists leads or deals can read them (for filters); admins manage them.
router.get('/territories', requireAnyPermission([P.LEAD.LIST, P.DEAL.LIST, P.SETTINGS.MANAGE]), asyncHandler(crm.listTerritoriesHandler));
router.post('/territories', requirePermission(P.SETTINGS.MANAGE), asyncHandler(crm.createTerritoryHandler));
router.put('/territories/order', requirePermission(P.SETTINGS.MANAGE), asyncHandler(crm.reorderTerritoriesHandler));
router.post('/territories/recalculate', requirePermission(P.SETTINGS.MANAGE), asyncHandler(crm.recalculateTerritoriesHandler));
router.patch('/territories/:id', requirePermission(P.SETTINGS.MANAGE), asyncHandler(crm.updateTerritoryHandler));
router.delete('/territories/:id', requirePermission(P.SETTINGS.MANAGE), asyncHandler(crm.deleteTerritoryHandler));
router.get('/lead-assignment', requirePermission(P.SETTINGS.MANAGE), asyncHandler(crm.getLeadAssignmentHandler));
router.put('/lead-assignment', requirePermission(P.SETTINGS.MANAGE), asyncHandler(crm.saveLeadAssignmentHandler));
router.post('/lead-assignment/run', requirePermission(P.SETTINGS.MANAGE), asyncHandler(crm.runLeadAssignmentHandler));
// Free and throwaway email domains (AUT-273): the company's own additions and allowed domains.
router.get('/email-domains', requireAnyPermission([P.LEAD.LIST, P.SETTINGS.MANAGE]), asyncHandler(async (req, res) => {
  const { getEmailDomainSettings } = await import('./emailDomains');
  res.json({ success: true, data: await getEmailDomainSettings(requireWorkspaceId((req as { activeOrganizationId?: string }).activeOrganizationId)) });
}));
router.put('/email-domains', requirePermission(P.SETTINGS.MANAGE), asyncHandler(async (req, res) => {
  const { saveEmailDomainSettings } = await import('./emailDomains');
  const r = req as unknown as { activeOrganizationId?: string; user?: { id: string } };
  res.json({ success: true, data: await saveEmailDomainSettings(requireWorkspaceId(r.activeOrganizationId), (req.body ?? {}) as Record<string, unknown>, r.user!.id) });
}));
router.get('/stage-rules', requireAnyPermission([P.LEAD.LIST, P.DEAL.LIST, P.SETTINGS.MANAGE]), asyncHandler(crm.getStageRulesHandler));
router.put('/stage-rules', requirePermission(P.SETTINGS.MANAGE), asyncHandler(crm.updateStageRulesHandler));
router.post('/quotes', requirePermission(P.QUOTE.CREATE), asyncHandler(crm.createQuote));
// Quotation PDF and its template (AUT-251), made on the server from the same layout as invoices.
type QR = { activeOrganizationId?: string; user?: { id?: string }; params: Record<string, string>; body?: Record<string, unknown>; query: Record<string, unknown> };
const quoteOrg = (req: QR) => toOrgOid(requireWorkspaceId(req.activeOrganizationId));
router.get('/quotes/:id/pdf', requireAnyPermission([P.QUOTE.READ, P.QUOTE.LIST]), asyncHandler(async (req, res) => {
  const r = req as unknown as QR;
  sendPdf(res, await buildQuotePdf(quoteOrg(r), r.params.id), r.query.download ? 'attachment' : 'inline');
}));
router.get('/settings/quote-template', requireAnyPermission([P.SETTINGS.MANAGE, P.QUOTE.LIST]), asyncHandler(async (req, res) => {
  const { saved, ...template } = await getQuoteTemplate(quoteOrg(req as unknown as QR));
  res.json({ success: true, data: { template, saved } });
}));
router.put('/settings/quote-template', requirePermission(P.SETTINGS.MANAGE), asyncHandler(async (req, res) => {
  const r = req as unknown as QR;
  const { template, changed } = await saveQuoteTemplate(quoteOrg(r), r.body ?? {});
  const { saved, ...rest } = template;
  logAudit({ userId: r.user?.id, action: 'crm.settings.quote_template', resourceType: 'crm_settings', resourceId: String(quoteOrg(r)), meta: { changed } });
  res.json({ success: true, data: { template: rest, saved } });
}));
router.post('/settings/quote-template/preview', requirePermission(P.SETTINGS.MANAGE), asyncHandler(async (req, res) => {
  const r = req as unknown as QR;
  sendPdf(res, await previewQuotePdf(quoteOrg(r), r.body ?? {}));
}));
router.get('/quotes/:id', requireAnyPermission([P.QUOTE.READ, P.QUOTE.LIST]), asyncHandler(crm.getQuote));
router.patch('/quotes/:id', requirePermission(P.QUOTE.UPDATE), asyncHandler(crm.updateQuote));
router.delete('/quotes/:id', requirePermission(P.QUOTE.DELETE), asyncHandler(crm.deleteQuote));
router.post('/quotes/:id/lines', requirePermission(P.QUOTE.UPDATE), describeBody(crmBodies.addQuoteLines), asyncHandler(crm.addQuoteLines));
router.patch('/quotes/:id/lines/:index', requirePermission(P.QUOTE.UPDATE), describeBody(crmBodies.changeQuoteLine), asyncHandler(crm.changeQuoteLine));
router.delete('/quotes/:id/lines/:index', requirePermission(P.QUOTE.UPDATE), asyncHandler(crm.removeQuoteLine));
router.post('/quotes/:id/duplicate', requirePermission(P.QUOTE.CREATE), describeBody(crmBodies.duplicateQuote), asyncHandler(crm.duplicateQuote));
router.post('/quotes/:id/send', requirePermission(P.QUOTE.UPDATE), asyncHandler(crm.sendQuote));

router.get('/contracts', requirePermission(P.CONTRACT.LIST), asyncHandler(crm.listContracts));
router.post('/contracts', requirePermission(P.CONTRACT.CREATE), asyncHandler(crm.createContract));
router.get('/contracts/:id/burn-down', requirePermission(P.CONTRACT.READ), asyncHandler(crm.getContractBurnDown));
router.get('/contracts/:id', requirePermission(P.CONTRACT.READ), asyncHandler(crm.getContract));
router.patch('/contracts/:id', requirePermission(P.CONTRACT.UPDATE), asyncHandler(crm.updateContract));
router.delete('/contracts/:id', requirePermission(P.CONTRACT.DELETE), asyncHandler(crm.deleteContract));
// The contracts dashboard is at /contracts/dashboard; the copy here was removed (AUT-445).
router.get('/campaigns', requirePermission(P.CAMPAIGN.LIST), asyncHandler(crm.listCampaigns));
router.post('/campaigns', requirePermission(P.CAMPAIGN.CREATE), asyncHandler(crm.createCampaign));
router.get('/campaigns/:id', requireAnyPermission([P.CAMPAIGN.READ, P.CAMPAIGN.LIST]), asyncHandler(crm.getCampaign));
router.patch('/campaigns/:id', requirePermission(P.CAMPAIGN.UPDATE), asyncHandler(crm.updateCampaign));
router.delete('/campaigns/:id', requirePermission(P.CAMPAIGN.DELETE), asyncHandler(crm.deleteCampaign));

router.get('/webhooks', requirePermission(P.SETTINGS.MANAGE), asyncHandler(crm.listWebhooks));
router.post('/webhooks', requirePermission(P.SETTINGS.MANAGE), asyncHandler(crm.createWebhook));
router.patch('/webhooks/:id', requirePermission(P.SETTINGS.MANAGE), asyncHandler(crm.updateWebhook));
router.delete('/webhooks/:id', requirePermission(P.SETTINGS.MANAGE), asyncHandler(crm.deleteWebhook));
router.get('/webhooks/:id/deliveries', requirePermission(P.SETTINGS.MANAGE), asyncHandler(crm.listWebhookDeliveries));
router.get('/webhooks/:id/deliveries/:deliveryId', requirePermission(P.SETTINGS.MANAGE), asyncHandler(crm.getWebhookDelivery));
router.post('/webhooks/:id/deliveries/:deliveryId/resend', requirePermission(P.SETTINGS.MANAGE), asyncHandler(crm.resendWebhookDelivery));
router.post('/webhooks/:id/test', requirePermission(P.SETTINGS.MANAGE), asyncHandler(crm.testWebhook));

export const crmRoutes = router;
