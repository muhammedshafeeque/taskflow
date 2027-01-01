import express from 'express';
import { Router, Request, Response } from 'express';
import { scimRoutes } from '../modules/auth/sso/scim.routes';
import { requestContextMiddleware } from '../utils/requestContext';
import { ingestLimiter, publicLimiter } from '../middleware/rateLimit';
import { authMiddleware } from '../middleware/auth.middleware';
import { requireModuleEnabled } from '../middleware/requireModuleEnabled';
import { authRoutes } from '../modules/auth/auth.routes';
import { workspaceInvitationRoutes } from '../modules/organizations/workspaceInvitations.routes';
import { usersRoutes } from '../modules/users/users.routes';
import { rolesRoutes } from '../modules/roles/roles.routes';
import { projectsRoutes } from '../modules/projects/projects.routes';
import { issuesRoutes } from '../modules/issues/issues.routes';
import { boardsRoutes } from '../modules/boards/boards.routes';
import { sprintsRoutes } from '../modules/sprints/sprints.routes';
import { commentsRoutes } from '../modules/comments/comments.routes';
import { workLogsRoutes } from '../modules/workLogs/workLogs.routes';
import { timesheetDraftRouter } from '../modules/workLogs/timesheetDraft.routes';
import { timesheetApprovalRouter } from '../modules/workLogs/timesheetApproval';
import { globalTimesheetHandler, timesheetDetailsHandler, timesheetExportHandler } from '../modules/workLogs/workLogs.controller';
import { inboxRoutes } from '../modules/inbox/inbox.routes';
import { invitationsRoutes } from '../modules/invitations/invitations.routes';
import { pushSubscriptionsRoutes } from '../modules/pushSubscriptions/pushSubscriptions.routes';
import { pushRoutes } from '../modules/push/push.routes';
import { uploadsRoutes } from '../modules/uploads/uploads.routes';
import { attachmentsRoutes } from '../modules/attachments/attachments.routes';
import { savedFiltersRoutes } from '../modules/savedFilters/savedFilters.routes';
import { dashboardRoutes } from '../modules/dashboard/dashboard.routes';
import { auditLogsRoutes } from '../modules/auditLogs/auditLog.routes';
import { projectTemplatesRoutes } from '../modules/projectTemplates/projectTemplates.routes';
import { designationTemplatesRoutes } from '../modules/projects/designationTemplates.routes';
import { adminRoutes } from '../modules/admin/admin.routes';
import { analyticsRoutes } from '../modules/analytics/analytics.routes';
import { reportsRoutes } from '../modules/reports/reports.routes';
import { notificationsRoutes } from '../modules/notifications/notifications.routes';
import { customerOrgRoutes } from '../modules/customer-portal/customer-org/customerOrg.routes';
import { crmRoutes } from '../modules/crm/crm.routes';
import { serviceDeskRoutes } from '../modules/service-desk/serviceDesk.routes';
import { resourcesRoutes } from '../modules/resources/resources.routes';
import { contractsRoutes } from '../modules/contracts/contracts.routes';
import { billingRoutes } from '../modules/billing/billing.routes';
import { billingPdfPublicRoutes } from '../modules/billing/pdf/pdf.routes';
import { coreRoutes } from '../modules/core/core.routes';
import { hrmsRoutes } from '../modules/hrms/hrms.routes';
import { assetsRoutes } from '../modules/assets/assets.routes';
import { procurementRoutes } from '../modules/procurement/procurement.routes';
import { accountsRoutes } from '../modules/accounts/accounts.routes';
import { guardRoutes } from '../modules/guard/guard.routes';
import { radarRoutes } from '../modules/radar/radar.routes';
import { automationsRoutes } from '../modules/automations/automations.routes';
import { approvalsRoutes } from '../modules/approvals/approvals.routes';
import { documentsRoutes } from '../modules/documents/documents.routes';
import { docsRoutes } from '../modules/docs/docs.routes';
import { mcpRoutes } from '../modules/mcp/mcp.routes';
import { calendarRoutes } from '../modules/calendar/calendar.routes';
import { searchRoutes } from '../modules/search/search.routes';
import { linksRoutes } from '../modules/links/links.routes';
import { bookmarksRoutes } from '../modules/bookmarks/bookmarks.routes';
import { customer360Routes } from '../modules/customer360/customer360.routes';
import { employee360Routes } from '../modules/employee360/employee360.routes';
import { aiRoutes } from '../modules/ai/ai.routes';
import { apiTokenRoutes } from '../modules/apiTokens/apiToken.routes';
import { publicSigningRoutes } from '../modules/documents/publicSigning.routes';
import { contractLinkSigningRoutes } from '../modules/crm/contracts/contractLinkSigning.routes';
import { meRoutes } from '../modules/me/me.routes';
import { announcementRoutes } from '../modules/announcements/announcements';
import { insightsRoutes } from '../modules/insights/profitability';
import { mailRoutes } from '../modules/mail/mail.routes';
import { commissionRoutes } from '../modules/crm/commissions/commissions';
import { statusPageRoutes, postmortemRoutes, publicStatusRoutes } from '../modules/monitor/statusPage';
import { publicCsatRoutes } from '../modules/service-desk/publicCsat.routes';
import { customerQuoteRoutes, publicQuoteRoutes } from '../modules/crm/quotes/customerQuotes';
import { customerContractRoutes } from '../modules/crm/contracts/customerContracts.routes';
import { customerInvoiceRoutes } from '../modules/billing/customerInvoices.routes';
import { publicCareersRoutes, publicOfferRoutes, publicPayslipRoutes } from '../modules/hrms/publicHiring.routes';
import { monitorStaffRoutes, monitorIngestRoutes } from '../modules/monitor/monitor.routes';
import { internalPaRoutes } from '../modules/internal/pa.internal.routes';
import { customerRoleRoutes } from '../modules/customer-portal/customer-role/customerRole.routes';
import { customerUserRoutes } from '../modules/customer-portal/customer-user/customerUser.routes';
import { customerProjectMappingRoutes } from '../modules/customer-portal/customer-project-mapping/customerProjectMapping.routes';
import { customerRequestRoutes } from '../modules/customer-portal/customer-request/customerRequest.routes';
import { customerStatusReportRoutes } from '../modules/projects/projectGovernance';
import { customerRequirementRoutes } from '../modules/requirements/requirements.routes';
import { customerKbRoutes } from '../modules/customer-portal/customer-kb/customerKb.routes';
import { customerTicketRoutes } from '../modules/customer-portal/customer-ticket/customerTicket.routes';
import { customerReleaseNotesRoutes } from '../modules/projects/releaseNotes/releaseNotes.routes';
import { customerAuthRoutes } from '../modules/customer-portal/customer-auth/customerAuth.routes';
import { organizationsRoutes } from '../modules/organizations/organizations.routes';
import { updatesRoutes } from '../modules/updates/updates.routes';
import { webhooksRoutes } from './webhooks.routes';

const router = Router();
// The request behind security events: IP, browser and session (AUT-178).
router.use(requestContextMiddleware);

const pmEnabled = requireModuleEnabled('pm');
const resourcesEnabled = requireModuleEnabled('resources');
const crmEnabled = requireModuleEnabled('crm');
const contractsEnabled = requireModuleEnabled('contracts');
const billingEnabled = requireModuleEnabled('billing');
const accountsEnabled = requireModuleEnabled('accounts');
const hrmsEnabled = requireModuleEnabled('hrms');
const assetsEnabled = requireModuleEnabled('assets');
const procurementEnabled = requireModuleEnabled('procurement');
const serviceEnabled = requireModuleEnabled('service');
const portalAdminEnabled = requireModuleEnabled('portal-admin');
const calendarEnabled = requireModuleEnabled('calendar');
const documentsEnabled = requireModuleEnabled('documents');
const monitorEnabled = requireModuleEnabled('monitor');

router.get('/health', (_req: Request, res: Response) => {
  res.status(200).json({
    success: true,
    data: { status: 'ok', timestamp: new Date().toISOString() },
  });
});

router.use('/auth', authRoutes);
// SCIM 2.0 provisioning from a workspace's identity provider (AUT-177).
router.use('/scim/v2', express.json({ type: ['application/json', 'application/scim+json'] }), scimRoutes);
router.use('/organizations', organizationsRoutes);
router.use('/auth/users', usersRoutes);
router.use('/auth/roles', rolesRoutes);
router.get('/timesheet/details', authMiddleware, pmEnabled, ...timesheetDetailsHandler);
router.get('/timesheet/export', authMiddleware, pmEnabled, ...timesheetExportHandler);
router.use('/timesheet/approvals', authMiddleware, pmEnabled, timesheetApprovalRouter);
router.use('/timesheet/draft', authMiddleware, pmEnabled, timesheetDraftRouter);
router.get('/timesheet', authMiddleware, pmEnabled, ...globalTimesheetHandler);
router.use('/users', usersRoutes);
router.use('/roles', rolesRoutes);
router.use('/inbox', inboxRoutes);
router.use('/workspace-invitations', workspaceInvitationRoutes);
router.use('/invitations', invitationsRoutes);
router.use('/push-subscriptions', pushSubscriptionsRoutes);
router.use('/push', pushRoutes);
router.use('/projects', pmEnabled, projectsRoutes);
router.use('/issues', pmEnabled, issuesRoutes);
router.use('/issues/:issueId/comments', pmEnabled, commentsRoutes);
router.use('/issues/:issueId/work-logs', pmEnabled, workLogsRoutes);
router.use('/issues/:issueId/attachments', pmEnabled, attachmentsRoutes);
router.use('/boards', pmEnabled, boardsRoutes);
router.use('/sprints', pmEnabled, sprintsRoutes);
router.use('/saved-filters', pmEnabled, savedFiltersRoutes);
router.use('/dashboard', pmEnabled, dashboardRoutes);
router.use('/audit-logs', pmEnabled, auditLogsRoutes);
router.use('/project-templates', pmEnabled, projectTemplatesRoutes);
router.use('/project-designation-templates', pmEnabled, designationTemplatesRoutes);
router.use('/docs', pmEnabled, docsRoutes);
// Mounted before /admin: the admin router guards everything under it with license.view.
router.use('/admin/customer-orgs', portalAdminEnabled, customerOrgRoutes);
router.use('/admin', adminRoutes);
router.use('/analytics', pmEnabled, analyticsRoutes);
router.use('/reports', pmEnabled, reportsRoutes);
router.use('/notifications', notificationsRoutes);
router.use('/uploads', uploadsRoutes);
router.use('/webhooks', webhooksRoutes);
router.use('/ai', aiRoutes);
router.use('/api-tokens', apiTokenRoutes);
// AI assistants over the Model Context Protocol; tools call this API with the caller's own token.
router.use('/mcp', mcpRoutes);
router.use('/public/sign', publicLimiter, publicSigningRoutes);
// A customer contact with no portal account signs a contract through a personal link (AUT-295).
router.use('/public/contract-sign', publicLimiter, contractsEnabled, contractLinkSigningRoutes);
router.use('/public/csat', publicLimiter, publicCsatRoutes);
router.use('/public/status', publicLimiter, publicStatusRoutes);
// Customers accept or reject quotations from the emailed link (AUT-32).
router.use('/public/quotes', publicLimiter, crmEnabled, publicQuoteRoutes);
// Offer letters and the careers page (AUT-37).
router.use('/public/offers', publicLimiter, hrmsEnabled, publicOfferRoutes);
router.use('/public/careers', publicLimiter, hrmsEnabled, publicCareersRoutes);
router.use('/public/payslips', publicLimiter, hrmsEnabled, publicPayslipRoutes);
router.use('/me', meRoutes);
router.use('/updates', updatesRoutes);
router.use('/announcements', announcementRoutes);
router.use('/insights', insightsRoutes);
router.use('/mail', mailRoutes);

// Customer Portal routes (customer-facing always available; admin portal gated)
router.use('/customer/auth', customerAuthRoutes);
router.use('/customer/team', customerUserRoutes);
router.use('/customer/roles', customerRoleRoutes);
router.use('/customer/projects', customerProjectMappingRoutes);
router.use('/customer/requests', customerRequestRoutes);
router.use('/customer/kb', customerKbRoutes);
router.use('/customer/status-reports', customerStatusReportRoutes);
router.use('/customer/requirements', customerRequirementRoutes);
router.use('/customer/tickets', customerTicketRoutes);
router.use('/customer/release-notes', customerReleaseNotesRoutes);
router.use('/customer/quotes', crmEnabled, customerQuoteRoutes);
router.use('/customer/contracts', contractsEnabled, customerContractRoutes);
// The organisation's invoices and statement (AUT-153).
router.use('/customer/invoices', billingEnabled, customerInvoiceRoutes);
router.use('/crm/commissions', crmEnabled, commissionRoutes);
router.use('/crm', crmEnabled, crmRoutes);
router.use('/contracts', contractsEnabled, contractsRoutes);
// Signed PDF links open without signing in (AUT-155), so they come before the signed-in billing routes.
router.use('/billing/pdf', billingEnabled, billingPdfPublicRoutes);
router.use('/billing', billingEnabled, billingRoutes);
router.use('/core', coreRoutes);
router.use('/resources', resourcesEnabled, resourcesRoutes);
router.use('/service', serviceEnabled, serviceDeskRoutes);
router.use('/hrms', hrmsEnabled, hrmsRoutes);
router.use('/assets', assetsEnabled, assetsRoutes);
router.use('/procurement', procurementEnabled, procurementRoutes);
router.use('/approvals', approvalsRoutes);
router.use('/automations', automationsRoutes);
router.use('/radar', radarRoutes);
router.use('/guard', guardRoutes);
router.use('/accounts', accountsEnabled, accountsRoutes);
router.use('/documents', documentsEnabled, documentsRoutes);
router.use('/calendar', calendarEnabled, calendarRoutes);
router.use('/monitor/status-pages', monitorEnabled, statusPageRoutes);
router.use('/monitor/postmortems', monitorEnabled, postmortemRoutes);
router.use('/monitor', ingestLimiter, monitorEnabled, monitorIngestRoutes);
router.use('/monitor', monitorEnabled, monitorStaffRoutes);
// First-party WhatsApp PA (internal key, private network only — nginx never routes /api/internal).
router.use('/internal/pa', internalPaRoutes);
router.use('/search', searchRoutes);
router.use('/links', linksRoutes);
// Quick Access pins on Home (AUT-383).
router.use('/bookmarks', bookmarksRoutes);
router.use('/customer-360', customer360Routes);
router.use('/employee-360', employee360Routes);

export const apiRoutes = router;
