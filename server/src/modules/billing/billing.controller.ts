import { Request, Response } from 'express';
import type { AuthPayload } from '../../types/express';
import { ApiError } from '../../utils/ApiError';
import * as billing from './billing.service';
import * as payments from './billingPayments.service';

function ws(req: Request & { user?: AuthPayload; activeOrganizationId?: string }) {
  return req.activeOrganizationId;
}

function uid(req: Request & { user?: AuthPayload }) {
  const id = req.user?.id;
  if (!id) throw new ApiError(401, 'Unauthorized');
  return id;
}

export async function getDashboard(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  const data = await billing.getBillingDashboard(ws(req));
  res.json({ success: true, data });
}

export async function listSubscriptions(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  const q = req.query as { status?: string; accountId?: string };
  const data = await billing.listSubscriptions(ws(req), q);
  res.json({ success: true, data });
}

export async function createSubscription(req: Request & { user?: AuthPayload }, res: Response) {
  const data = await billing.createSubscription(ws(req), req.body, uid(req));
  res.status(201).json({ success: true, data });
}

export async function updateSubscription(req: Request & { user?: AuthPayload }, res: Response) {
  const data = await billing.updateSubscription(req.params.id, ws(req), req.body);
  res.json({ success: true, data });
}

export async function deleteSubscription(req: Request & { user?: AuthPayload }, res: Response) {
  const data = await billing.deleteSubscription(req.params.id, ws(req), uid(req));
  res.json({ success: true, data });
}

export async function generateSubscriptionInvoice(req: Request & { user?: AuthPayload }, res: Response) {
  const data = await billing.generateSubscriptionInvoice(req.params.id, ws(req), uid(req));
  res.status(201).json({ success: true, data });
}

export async function listInvoices(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  // Paged (AUT-156), in the same shape as other paged lists: { data, total, page, limit, totalPages }.
  const { rows, pagination } = await billing.listInvoices(ws(req), req.query as Record<string, unknown>);
  res.json({ success: true, data: { data: rows, ...pagination } });
}

export async function getInvoice(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  const data = await billing.getInvoiceById(req.params.id, ws(req));
  res.json({ success: true, data });
}

export async function createInvoice(req: Request & { user?: AuthPayload }, res: Response) {
  const data = await billing.createInvoice(ws(req), req.body, uid(req));
  res.status(201).json({ success: true, data });
}

export async function updateInvoice(req: Request & { user?: AuthPayload }, res: Response) {
  const data = await billing.updateInvoice(req.params.id, ws(req), req.body, uid(req));
  res.json({ success: true, data });
}

export async function recordPayment(req: Request & { user?: AuthPayload }, res: Response) {
  const data = await billing.recordPayment(req.params.id, ws(req), req.body ?? {}, undefined, uid(req));
  res.json({ success: true, data });
}

// ── Payment register (AUT-150) ──────────────────────────────────────────

export async function listPayments(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  res.json({ success: true, data: await payments.listPayments(ws(req), req.query as Record<string, unknown>) });
}

export async function listInvoicePayments(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  res.json({ success: true, data: await payments.listPayments(ws(req), { invoiceId: req.params.id }) });
}

export async function getPayment(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  res.json({ success: true, data: await payments.getPayment(req.params.id, ws(req)) });
}

export async function createPayment(req: Request & { user?: AuthPayload }, res: Response) {
  const data = await payments.createPayment(ws(req), req.body ?? {}, { source: 'manual', actorUserId: uid(req) });
  res.status(201).json({ success: true, data });
}

export async function applyPaymentCredit(req: Request & { user?: AuthPayload }, res: Response) {
  res.json({ success: true, data: await payments.applyPaymentCredit(req.params.id, ws(req), req.body ?? {}, uid(req)) });
}

export async function reversePayment(req: Request & { user?: AuthPayload }, res: Response) {
  res.json({ success: true, data: await payments.reversePayment(req.params.id, ws(req), req.body ?? {}, uid(req)) });
}

export async function refundPayment(req: Request & { user?: AuthPayload }, res: Response) {
  res.json({ success: true, data: await payments.refundPayment(req.params.id, ws(req), req.body ?? {}, uid(req)) });
}

export async function customerCredit(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  res.json({ success: true, data: await payments.customerCredit(req.params.accountId, ws(req)) });
}

export async function deleteInvoice(req: Request & { user?: AuthPayload }, res: Response) {
  const data = await billing.deleteInvoice(req.params.id, ws(req), uid(req));
  res.json({ success: true, data });
}

export async function listTax(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  const data = await billing.listTaxRules(ws(req));
  res.json({ success: true, data });
}

export async function createTax(req: Request & { user?: AuthPayload }, res: Response) {
  const data = await billing.createTaxRule(ws(req), req.body);
  res.status(201).json({ success: true, data });
}

export async function updateTax(req: Request & { user?: AuthPayload }, res: Response) {
  const data = await billing.updateTaxRule(req.params.id, ws(req), req.body);
  res.json({ success: true, data });
}

export async function deleteTax(req: Request & { user?: AuthPayload }, res: Response) {
  const data = await billing.deleteTaxRule(req.params.id, ws(req));
  res.json({ success: true, data });
}

export async function getTimeToInvoice(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  const data = await billing.getUnbilledTimeSummary(ws(req));
  res.json({ success: true, data });
}

export async function createFromTime(req: Request & { user?: AuthPayload }, res: Response) {
  const data = await billing.createInvoiceFromTime(ws(req), req.body, uid(req));
  res.status(201).json({ success: true, data });
}

export async function getSettings(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  res.json({ success: true, data: await billing.getBillingSettings(ws(req)) });
}

/** Change seats or price mid-cycle, with proration (AUT-152). */
export async function changeSubscription(req: Request & { user?: AuthPayload }, res: Response) {
  res.json({ success: true, data: await billing.changeSubscription(req.params.id, ws(req), req.body ?? {}, uid(req)) });
}

/** The default hourly rate (AUT-42). */
export async function updateSettings(req: Request & { user?: AuthPayload }, res: Response) {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const input = 'defaultHourlyRate' in body ? { defaultHourlyRate: body.defaultHourlyRate } : {};
  res.json({ success: true, data: await billing.updateBillingSettings(ws(req), input, uid(req)) });
}

/** Payment terms and automatic subscription invoicing (AUT-151). */
export async function updateInvoicingSettings(req: Request & { user?: AuthPayload }, res: Response) {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const input: Record<string, unknown> = {};
  for (const k of ['defaultPaymentTermsDays', 'autoInvoice', 'autoInvoiceMode', 'renewalNoticeDays']) if (k in body) input[k] = body[k];
  res.json({ success: true, data: await billing.updateBillingSettings(ws(req), input, uid(req)) });
}


export async function updateNumbering(req: Request & { user?: AuthPayload }, res: Response) {
  res.json({ success: true, data: await billing.updateInvoiceNumbering(ws(req), req.body ?? {}, uid(req)) });
}

export async function setDefaultTax(req: Request & { user?: AuthPayload }, res: Response) {
  res.json({ success: true, data: await billing.setDefaultTaxRule(ws(req), (req.body ?? {}).taxRuleId, uid(req)) });
}
