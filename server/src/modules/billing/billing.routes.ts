import { Router } from 'express';
import { describeBody } from '../../middleware/validate';
import { billingBodies } from '../../shared/routeBodies';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requireAnyPermission } from '../../middleware/requirePermission';
import { asyncHandler } from '../../utils/asyncHandler';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import * as ctrl from './billing.controller';
import { createPaymentLink, paymentsStatus } from './payments.service';
import * as paymentAccounts from './payments/paymentAccounts.service';
import { emailInvoice } from './billing.service';
import { buildCreditNotePdf, buildInvoicePdf, getInvoiceTemplate, saveInvoiceTemplate, signPdfLink } from './pdf/invoicePdf';
import { sendPdf } from './pdf/pdf.routes';
import * as reminders from './paymentReminders.service';
import * as invoiceList from './invoiceList.service';
import { logAudit } from '../auditLogs/logAudit';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import * as hsnSac from './hsnSac';
import * as standardTaxes from './standardTaxes';

const B = TASK_FLOW_PERMISSIONS.TASKFLOW.BILLING;

const readAny = [
  B.DASHBOARD.READ,
  B.SUBSCRIPTION.LIST,
  B.INVOICE.LIST,
  B.TIME_TO_INVOICE.READ,
  B.TAX.READ,
];

const subManage = [B.SUBSCRIPTION.MANAGE];
const invManage = [B.INVOICE.CREATE, B.INVOICE.MANAGE];
const invList = [B.INVOICE.LIST, B.INVOICE.CREATE, B.INVOICE.MANAGE, B.DASHBOARD.READ];
const ttiRead = [B.TIME_TO_INVOICE.READ, B.TIME_TO_INVOICE.MANAGE, B.DASHBOARD.READ];
const ttiManage = [B.TIME_TO_INVOICE.MANAGE, B.INVOICE.CREATE, B.INVOICE.MANAGE];
const taxRead = [B.TAX.READ, B.TAX.MANAGE, B.DASHBOARD.READ, B.INVOICE.LIST];
const taxManage = [B.TAX.MANAGE];

const router = Router();
router.use(authMiddleware);

router.get('/dashboard', requireAnyPermission(readAny), asyncHandler(ctrl.getDashboard));

router.get('/subscriptions', requireAnyPermission([B.SUBSCRIPTION.LIST, B.SUBSCRIPTION.MANAGE, B.DASHBOARD.READ]), asyncHandler(ctrl.listSubscriptions));
router.post('/subscriptions', requireAnyPermission(subManage), asyncHandler(ctrl.createSubscription));
router.patch('/subscriptions/:id', requireAnyPermission(subManage), asyncHandler(ctrl.updateSubscription));
router.delete('/subscriptions/:id', requireAnyPermission(subManage), asyncHandler(ctrl.deleteSubscription));
router.post('/subscriptions/:id/change', requireAnyPermission(subManage), asyncHandler(ctrl.changeSubscription));
router.post('/subscriptions/:id/invoice', requireAnyPermission([...subManage, ...invManage]), asyncHandler(ctrl.generateSubscriptionInvoice));

router.get('/invoices', requireAnyPermission(invList), asyncHandler(ctrl.listInvoices));
// Export and ageing (AUT-156) come before '/invoices/:id'.
router.get(
  '/invoices/export',
  requireAnyPermission(invList),
  asyncHandler(async (req, res) => {
    const r = req as unknown as PdfReq;
    const rows = await invoiceList.exportRows(r.activeOrganizationId, req.query as Record<string, unknown>);
    const format = req.query.format === 'xlsx' ? 'xlsx' : 'csv';
    const name = `invoices-${new Date().toISOString().slice(0, 10)}.${format}`;
    logAudit({ userId: r.user?.id, action: 'billing.invoice.export', resourceType: 'invoice', meta: { format, rows: rows.length, filters: req.query } });
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    if (format === 'xlsx') {
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.send(await invoiceList.toXlsx(rows));
    } else {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.send(`\ufeff${invoiceList.toCsv(rows)}`);
    }
  })
);
router.get(
  '/reports/receivables-ageing',
  requireAnyPermission(readAny),
  asyncHandler(async (req, res) => {
    const r = req as unknown as PdfReq;
    res.json({ success: true, data: await invoiceList.receivablesAgeing(r.activeOrganizationId, req.query as Record<string, unknown>) });
  })
);
router.get('/invoices/:id', requireAnyPermission(invList), asyncHandler(ctrl.getInvoice));
router.post('/invoices', requireAnyPermission(invManage), describeBody(billingBodies.createInvoice), asyncHandler(ctrl.createInvoice));
router.patch('/invoices/:id', requireAnyPermission([B.INVOICE.MANAGE]), describeBody(billingBodies.updateInvoice), asyncHandler(ctrl.updateInvoice));
router.post('/invoices/:id/pay', requireAnyPermission([B.INVOICE.MANAGE]), asyncHandler(ctrl.recordPayment));
router.get(
  '/payments/status',
  requireAnyPermission(invList),
  asyncHandler(async (req, res) => {
    res.json({ success: true, data: await paymentsStatus((req as { activeOrganizationId?: string }).activeOrganizationId) });
  })
);
// Payment register (AUT-150). '/payments/status' above stays ahead of '/payments/:id'.
router.get('/payments', requireAnyPermission(invList), asyncHandler(ctrl.listPayments));
router.post('/payments', requireAnyPermission([B.INVOICE.MANAGE]), asyncHandler(ctrl.createPayment));
router.get('/payments/:id', requireAnyPermission(invList), asyncHandler(ctrl.getPayment));
router.post('/payments/:id/apply', requireAnyPermission([B.INVOICE.MANAGE]), asyncHandler(ctrl.applyPaymentCredit));
router.post('/payments/:id/reverse', requireAnyPermission([B.INVOICE.MANAGE]), asyncHandler(ctrl.reversePayment));
router.post('/payments/:id/refund', requireAnyPermission([B.INVOICE.MANAGE]), asyncHandler(ctrl.refundPayment));
router.get('/invoices/:id/payments', requireAnyPermission(invList), asyncHandler(ctrl.listInvoicePayments));
router.get('/accounts/:accountId/credit', requireAnyPermission(invList), asyncHandler(ctrl.customerCredit));
router.post(
  '/invoices/:id/email',
  requireAnyPermission([B.INVOICE.MANAGE]),
  asyncHandler(async (req, res) => {
    const data = await emailInvoice(req.params.id, (req as { activeOrganizationId?: string }).activeOrganizationId, req.body ?? {}, (req as { user?: { id?: string } }).user?.id);
    res.json({ success: true, data });
  })
);
router.post(
  '/invoices/:id/payment-link',
  requireAnyPermission([B.INVOICE.MANAGE]),
  asyncHandler(async (req, res) => {
    const email = typeof req.body?.email === 'string' && req.body.email.includes('@') ? req.body.email.trim() : undefined;
    const data = await createPaymentLink(req.params.id, (req as { activeOrganizationId?: string }).activeOrganizationId, email);
    res.json({ success: true, data });
  })
);
router.delete('/invoices/:id', requireAnyPermission([B.INVOICE.MANAGE]), asyncHandler(ctrl.deleteInvoice));

router.get('/tax', requireAnyPermission(taxRead), asyncHandler(ctrl.listTax));
// HSN and SAC codes (AUT-266): only for companies in India. A code that isn't in the list is a warning, never a block.
router.get('/hsn-sac/search', requireAnyPermission([...taxRead, ...invManage]), asyncHandler(async (req, res) => {
  const orgId = (req as { activeOrganizationId?: string }).activeOrganizationId;
  const enabled = await hsnSac.hsnSacEnabled(orgId);
  res.json({ success: true, data: { enabled, results: enabled ? await hsnSac.searchHsnSac(req.query.q, req.query.type) : [] } });
}));
router.get('/hsn-sac/check', requireAnyPermission([...taxRead, ...invManage]), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await hsnSac.checkHsnSac((req as { activeOrganizationId?: string }).activeOrganizationId, req.query.code) });
}));
router.post('/tax', requireAnyPermission(taxManage), asyncHandler(ctrl.createTax));
// Add standard taxes (AUT-267): the starter rules for the company's country, added only when ticked.
router.get('/tax/standard', requireAnyPermission(taxRead), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await standardTaxes.standardTaxesFor((req as { activeOrganizationId?: string }).activeOrganizationId) });
}));
router.post('/tax/standard', requireAnyPermission(taxManage), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await standardTaxes.addStandardTaxes((req as { activeOrganizationId?: string }).activeOrganizationId, req.body?.keys) });
}));
router.put('/tax/default', requireAnyPermission(taxManage), asyncHandler(ctrl.setDefaultTax));
router.patch('/tax/:id', requireAnyPermission(taxManage), asyncHandler(ctrl.updateTax));
router.delete('/tax/:id', requireAnyPermission(taxManage), asyncHandler(ctrl.deleteTax));

router.get('/time-to-invoice', requireAnyPermission(ttiRead), asyncHandler(ctrl.getTimeToInvoice));
router.post('/time-to-invoice', requireAnyPermission(ttiManage), asyncHandler(ctrl.createFromTime));
// Default hourly rate for time to invoice (AUT-42).
router.get('/settings', requireAnyPermission([...ttiRead, ...invList]), asyncHandler(ctrl.getSettings));
router.put('/settings', requireAnyPermission([B.TIME_TO_INVOICE.MANAGE, B.INVOICE.MANAGE]), asyncHandler(ctrl.updateSettings));
// Payment terms and automatic subscription invoicing (AUT-151).
router.put('/settings/invoicing', requireAnyPermission([B.INVOICE.MANAGE, B.SUBSCRIPTION.MANAGE]), asyncHandler(ctrl.updateInvoicingSettings));
router.put('/settings/numbering', requireAnyPermission([B.INVOICE.MANAGE]), asyncHandler(ctrl.updateNumbering));

// Invoice and credit note PDFs made on the server, from the workspace template (AUT-155).
type PdfReq = { activeOrganizationId?: string; user?: { id?: string }; params: Record<string, string>; body?: Record<string, unknown>; query: Record<string, unknown> };
const orgOf = (req: PdfReq) => toOrgOid(requireWorkspaceId(req.activeOrganizationId));
router.get(
  '/settings/invoice-template',
  requireAnyPermission(invList),
  asyncHandler(async (req, res) => {
    const { saved, ...template } = await getInvoiceTemplate(orgOf(req as unknown as PdfReq));
    res.json({ success: true, data: { template, saved } });
  })
);
router.put(
  '/settings/invoice-template',
  requireAnyPermission([B.INVOICE.MANAGE]),
  asyncHandler(async (req, res) => {
    const r = req as unknown as PdfReq;
    const { saved, ...template } = await saveInvoiceTemplate(orgOf(r), r.body ?? {});
    logAudit({ userId: r.user?.id, action: 'billing.settings.invoice_template', resourceType: 'billing_settings', resourceId: String(orgOf(r)), meta: { fields: Object.keys(r.body ?? {}) } });
    res.json({ success: true, data: { template, saved } });
  })
);
router.get(
  '/invoices/:id/pdf',
  requireAnyPermission(invList),
  asyncHandler(async (req, res) => {
    sendPdf(res, await buildInvoicePdf(orgOf(req as unknown as PdfReq), req.params.id), req.query.download ? 'attachment' : 'inline');
  })
);
router.get(
  '/invoices/:id/pdf-link',
  requireAnyPermission(invList),
  asyncHandler(async (req, res) => {
    const org = orgOf(req as unknown as PdfReq);
    await buildInvoicePdf(org, req.params.id); // 404 for an invoice that isn't this workspace's
    res.json({ success: true, data: { url: signPdfLink('invoice', String(org), req.params.id) } });
  })
);
// The workspace's own payment account (AUT-249). Secrets go in, never come back out.
type PayReq = { activeOrganizationId?: string; user?: { id?: string; permissions?: string[] }; body?: Record<string, unknown> };
router.get(
  '/settings/payment-account',
  requireAnyPermission([B.INVOICE.MANAGE, B.PAYMENTS.MANAGE]),
  asyncHandler(async (req, res) => {
    const r = req as unknown as PayReq;
    res.json({ success: true, data: await paymentAccounts.describePaymentAccount(requireWorkspaceId(r.activeOrganizationId), r.user?.permissions ?? []) });
  })
);
router.put(
  '/settings/payment-account',
  requireAnyPermission([B.PAYMENTS.MANAGE]),
  asyncHandler(async (req, res) => {
    const r = req as unknown as PayReq;
    res.json({ success: true, data: await paymentAccounts.savePaymentAccount(requireWorkspaceId(r.activeOrganizationId), String(r.user?.id ?? ''), r.user?.permissions ?? [], r.body ?? {}) });
  })
);
router.post(
  '/settings/payment-account/test',
  requireAnyPermission([B.PAYMENTS.MANAGE]),
  asyncHandler(async (req, res) => {
    const r = req as unknown as PayReq;
    res.json({ success: true, data: await paymentAccounts.testPaymentAccount(requireWorkspaceId(r.activeOrganizationId), r.user?.permissions ?? []) });
  })
);
// Payment reminders to customers (AUT-154).
router.get(
  '/settings/payment-reminders',
  requireAnyPermission(invList),
  asyncHandler(async (req, res) => {
    res.json({ success: true, data: await reminders.getReminderSettings(orgOf(req as unknown as PdfReq)) });
  })
);
router.put(
  '/settings/payment-reminders',
  requireAnyPermission([B.INVOICE.MANAGE]),
  asyncHandler(async (req, res) => {
    const r = req as unknown as PdfReq;
    res.json({ success: true, data: await reminders.saveReminderSettings(r.activeOrganizationId, r.body ?? {}, r.user?.id) });
  })
);
router.post(
  '/invoices/:id/reminders',
  requireAnyPermission([B.INVOICE.MANAGE]),
  asyncHandler(async (req, res) => {
    const r = req as unknown as PdfReq;
    res.json({ success: true, data: await reminders.setInvoiceRemindersPaused(req.params.id, r.activeOrganizationId, r.body ?? {}, r.user?.id) });
  })
);
// Send reminder now (AUT-312): the same email as the schedule's, kept on the invoice as sent by hand.
router.post(
  '/invoices/:id/reminders/send',
  requireAnyPermission([B.INVOICE.MANAGE]),
  asyncHandler(async (req, res) => {
    const r = req as unknown as PdfReq;
    res.json({ success: true, data: await reminders.sendReminderNow(req.params.id, r.activeOrganizationId, r.body ?? {}, r.user?.id) });
  })
);
router.post(
  '/accounts/:accountId/reminders',
  requireAnyPermission([B.INVOICE.MANAGE]),
  asyncHandler(async (req, res) => {
    const r = req as unknown as PdfReq;
    res.json({ success: true, data: await reminders.setAccountRemindersPaused(req.params.accountId, r.activeOrganizationId, r.body ?? {}, r.user?.id) });
  })
);
router.get(
  '/credit-notes/:id/pdf',
  requireAnyPermission([...invList, TASK_FLOW_PERMISSIONS.TASKFLOW.ACCOUNTS.CREDIT_NOTE.MANAGE]),
  asyncHandler(async (req, res) => {
    sendPdf(res, await buildCreditNotePdf(orgOf(req as unknown as PdfReq), req.params.id), req.query.download ? 'attachment' : 'inline');
  })
);

export const billingRoutes = router;
