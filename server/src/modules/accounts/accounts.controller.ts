import { Request, Response } from 'express';
import type { AuthPayload } from '../../types/express';
import { ApiError } from '../../utils/ApiError';
import * as accounts from './accounts.service';
import { listProcurementApprovers } from '../procurement/procurement.service';
import { generalLedger, generalLedgerCsv } from '../ledger/ledger.service';

function ws(req: Request & { activeOrganizationId?: string }) {
  return req.activeOrganizationId;
}
function uid(req: Request & { user?: AuthPayload }) {
  const id = req.user?.id;
  if (!id) throw new ApiError(401, 'Unauthorized');
  return id;
}

export async function getDashboard(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  res.json({ success: true, data: await accounts.getAccountsDashboard(ws(req)) });
}
/**
 * The general ledger of one account, from posted journal entries (AUT-165). `format=csv` downloads it. It used to be a
 * list made up from invoices and expenses, which counted drafts and did not agree with the trial balance.
 */
export async function getLedger(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  const q = { accountId: req.query.accountId, from: req.query.from, to: req.query.to };
  if (req.query.format === 'csv') {
    const { filename, csv } = await generalLedgerCsv(ws(req), q);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(csv);
    return;
  }
  res.json({ success: true, data: await generalLedger(ws(req), q) });
}

export async function listInvoices(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  res.json({ success: true, data: await accounts.listAccountInvoices(ws(req), req.query as Record<string, string>) });
}
export async function postInvoice(req: Request & { user?: AuthPayload }, res: Response) {
  res.json({ success: true, data: await accounts.postInvoiceToLedger(req.params.id, ws(req)) });
}

export async function listExpenses(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  res.json({ success: true, data: await accounts.listExpenses(ws(req), req.query as Record<string, string>) });
}
export async function createExpense(req: Request & { user?: AuthPayload }, res: Response) {
  res.status(201).json({ success: true, data: await accounts.createExpense(ws(req), req.body, uid(req)) });
}
export async function updateExpense(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  res.json({ success: true, data: await accounts.updateExpense(req.params.id, ws(req), req.body ?? {}) });
}
export async function transitionExpense(req: Request & { user?: AuthPayload }, res: Response) {
  const userId = uid(req);
  res.json({
    success: true,
    data: await accounts.transitionExpense(req.params.id, ws(req), req.body?.status, {
      userId,
      roleId: req.user?.roleId,
      permissions: req.user?.permissions ?? [],
    }),
  });
}
export async function getExpenseApprovalSettings(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  res.json({ success: true, data: await accounts.getExpenseApprovalSettings(ws(req)) });
}
export async function updateExpenseApprovalSettings(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  res.json({ success: true, data: await accounts.updateExpenseApprovalSettings(ws(req), req.body ?? {}) });
}
export async function listExpenseApprovers(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  res.json({ success: true, data: await listProcurementApprovers(ws(req)) });
}
export async function deleteExpense(req: Request & { user?: AuthPayload }, res: Response) {
  res.json({ success: true, data: await accounts.deleteExpense(req.params.id, ws(req), uid(req)) });
}

/** Void an approved or paid claim with a reason, reversing its entries (AUT-162). */
export async function voidExpense(req: Request & { user?: AuthPayload }, res: Response) {
  res.json({ success: true, data: await accounts.voidExpense(req.params.id, ws(req), { reason: req.body?.reason }, uid(req)) });
}
