import * as poReturns from './poReturns.service';
import { Request, Response } from 'express';
import type { AuthPayload } from '../../types/express';
import { ApiError } from '../../utils/ApiError';
import * as proc from './procurement.service';
import * as vendors from './vendorProfile.service';
import { uploadedFile } from '../uploads/singleFile';
import { sendStoredFile } from '../uploads/files.service';
import mongoose from 'mongoose';
import * as requests from './purchaseRequest.service';
import { checkPoBudget } from './poBudget';
import { buildPurchaseOrderPdf, sendPurchaseOrder as sendPo } from './poPdf';
import { PurchaseOrder } from './models/purchaseOrder.model';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { sendPdf } from '../billing/pdf/pdf.routes';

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
  res.json({ success: true, data: await proc.getProcurementDashboard(ws(req)) });
}

export async function getSettings(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  res.json({ success: true, data: await proc.getProcurementSettings(ws(req)) });
}
export async function updateSettings(req: Request & { user?: AuthPayload }, res: Response) {
  res.json({ success: true, data: await proc.updateProcurementSettings(ws(req), req.body ?? {}, uid(req)) });
}
export async function listApprovers(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  res.json({ success: true, data: await proc.listProcurementApprovers(ws(req)) });
}

export async function listVendors(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  res.json({ success: true, data: await proc.listVendors(ws(req)) });
}
export async function createVendor(req: Request & { user?: AuthPayload }, res: Response) {
  res.status(201).json({ success: true, data: await vendors.createVendor(ws(req), req.body ?? {}, uid(req)) });
}

// Vendor records (AUT-200).
const actor = (req: Request & { user?: AuthPayload }) => ({ userId: uid(req), permissions: req.user?.permissions ?? [] });
export async function getVendor(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  res.json({ success: true, data: await vendors.getVendor(ws(req), req.params.id) });
}
export async function updateVendor(req: Request & { user?: AuthPayload }, res: Response) {
  res.json({ success: true, data: await vendors.updateVendor(ws(req), req.params.id, req.body ?? {}, actor(req)) });
}
export async function deactivateVendor(req: Request & { user?: AuthPayload }, res: Response) {
  res.json({ success: true, data: await vendors.setVendorActive(ws(req), req.params.id, false, req.body?.reason, actor(req)) });
}
export async function reactivateVendor(req: Request & { user?: AuthPayload }, res: Response) {
  res.json({ success: true, data: await vendors.setVendorActive(ws(req), req.params.id, true, undefined, actor(req)) });
}
export async function addVendorBankAccount(req: Request & { user?: AuthPayload }, res: Response) {
  res.status(201).json({ success: true, data: await vendors.addBankAccount(ws(req), req.params.id, req.body ?? {}, actor(req)) });
}
export async function removeVendorBankAccount(req: Request & { user?: AuthPayload }, res: Response) {
  res.json({ success: true, data: await vendors.removeBankAccount(ws(req), req.params.id, req.params.bankId, actor(req)) });
}
export async function revealVendorBankAccount(req: Request & { user?: AuthPayload }, res: Response) {
  res.setHeader('Cache-Control', 'private, no-store');
  res.json({ success: true, data: await vendors.revealBankAccount(ws(req), req.params.id, req.params.bankId, actor(req)) });
}
export async function addVendorDocument(req: Request & { user?: AuthPayload }, res: Response) {
  res.status(201).json({ success: true, data: await vendors.addDocument(ws(req), req.params.id, req.body ?? {}, uploadedFile(req), actor(req)) });
}
export async function removeVendorDocument(req: Request & { user?: AuthPayload }, res: Response) {
  res.json({ success: true, data: await vendors.removeDocument(ws(req), req.params.id, req.params.docId, actor(req)) });
}
export async function vendorDocumentFile(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  const f = await vendors.documentFile(ws(req), req.params.id, req.params.docId);
  res.setHeader('Cache-Control', 'private, no-store');
  await sendStoredFile(res, f.key, f.name, req.headers.range);
}
export async function submitVendor(req: Request & { user?: AuthPayload }, res: Response) {
  res.json({ success: true, data: await vendors.submitVendor(ws(req), req.params.id, actor(req)) });
}
export async function decideVendor(req: Request & { user?: AuthPayload }, res: Response) {
  res.json({ success: true, data: await vendors.decideVendor(ws(req), req.params.id, req.body?.decision, req.body?.note, actor(req)) });
}

export async function listPurchaseOrders(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  res.json({ success: true, data: await proc.listPurchaseOrders(ws(req), req.query as Record<string, string>) });
}
export async function createPurchaseOrder(req: Request & { user?: AuthPayload }, res: Response) {
  res.status(201).json({ success: true, data: await proc.createPurchaseOrder(ws(req), req.body, uid(req)) });
}
export async function updatePurchaseOrder(req: Request & { user?: AuthPayload }, res: Response) {
  res.json({ success: true, data: await proc.updatePurchaseOrder(req.params.id, ws(req), req.body) });
}
export async function transitionPurchaseOrder(req: Request & { user?: AuthPayload }, res: Response) {
  const userId = uid(req);
  res.json({
    success: true,
    data: await proc.transitionPurchaseOrder(req.params.id, ws(req), req.body?.status, userId, {
      roleId: req.user?.roleId,
      permissions: req.user?.permissions ?? [],
    }, { reason: req.body?.reason }),
  });
}
export async function retryProvisioning(req: Request & { user?: AuthPayload }, res: Response) {
  res.json({ success: true, data: await proc.retryProvisioning(req.params.id, ws(req), uid(req)) });
}
export async function receivePurchaseOrder(req: Request & { user?: AuthPayload }, res: Response) {
  res.status(201).json({ success: true, data: await proc.receivePurchaseOrder(req.params.id, ws(req), req.body ?? {}, uid(req)) });
}
export async function deletePurchaseOrder(req: Request & { user?: AuthPayload }, res: Response) {
  res.json({ success: true, data: await proc.deletePurchaseOrder(req.params.id, ws(req), uid(req)) });
}

// ── Purchase requests, budgets, PO PDF and sending (AUT-201) ──────────────────

export async function listRequests(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  res.json({ success: true, data: await requests.listRequests(ws(req), req.query as Record<string, string>) });
}
export async function getRequest(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  res.json({ success: true, data: await requests.getRequest(ws(req), req.params.id) });
}
export async function addQuote(req: Request & { user?: AuthPayload }, res: Response) {
  res.json({ success: true, data: await requests.addQuote(ws(req), req.params.id, req.body ?? {}, uid(req), uploadedFile(req)) });
}
export async function removeQuote(req: Request & { user?: AuthPayload }, res: Response) {
  res.json({ success: true, data: await requests.removeQuote(ws(req), req.params.id, req.params.quoteId, uid(req)) });
}
export async function chooseQuote(req: Request & { user?: AuthPayload }, res: Response) {
  res.json({ success: true, data: await requests.chooseQuote(ws(req), req.params.id, req.body ?? {}, uid(req)) });
}
export async function rejectRequest(req: Request & { user?: AuthPayload }, res: Response) {
  res.json({ success: true, data: await requests.rejectRequest(ws(req), req.params.id, req.body ?? {}, uid(req)) });
}
export async function convertRequest(req: Request & { user?: AuthPayload }, res: Response) {
  res.status(201).json({ success: true, data: await requests.convertToPo(ws(req), req.params.id, req.body ?? {}, uid(req)) });
}
export async function purchaseOrderBudget(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  const orgOid = toOrgOid(requireWorkspaceId(ws(req)));
  const po = mongoose.isValidObjectId(req.params.id) ? await PurchaseOrder.findOne({ _id: req.params.id, taskflowOrganizationId: orgOid }).lean() : null;
  if (!po) throw new ApiError(404, 'Purchase order not found');
  res.json({ success: true, data: await checkPoBudget(orgOid, po) });
}
export async function purchaseOrderPdf(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  const file = await buildPurchaseOrderPdf(toOrgOid(requireWorkspaceId(ws(req))), req.params.id);
  sendPdf(res, file, req.query.download ? 'attachment' : 'inline');
}
export async function sendPurchaseOrder(req: Request & { user?: AuthPayload }, res: Response) {
  const userId = uid(req);
  res.json({ success: true, data: await sendPo(ws(req), req.params.id, req.body ?? {}, userId, { roleId: req.user?.roleId, permissions: req.user?.permissions ?? [] }) });
}

// AUT-331: close short, returns to the vendor and a vendor credit from a return.
export async function closePurchaseOrderShort(req: Request & { user?: AuthPayload }, res: Response) {
  res.json({ success: true, data: await poReturns.closePurchaseOrderShort(ws(req), req.params.id, req.body ?? {}, uid(req)) });
}
export async function returnToVendor(req: Request & { user?: AuthPayload }, res: Response) {
  res.status(201).json({ success: true, data: await poReturns.returnToVendor(ws(req), req.params.id, req.body ?? {}, uid(req)) });
}
export async function creditForReturn(req: Request & { user?: AuthPayload }, res: Response) {
  res.status(201).json({ success: true, data: await poReturns.creditForReturn(ws(req), req.params.id, req.params.returnId, String(uid(req) ?? '')) });
}

// AUT-334: a quote's file, and the chosen quote's file from the PO.
export async function quoteFile(req: Request & { user?: AuthPayload }, res: Response) {
  const f = await requests.quoteFile(ws(req), req.params.id, req.params.quoteId);
  res.setHeader('Cache-Control', 'private, no-store');
  await sendStoredFile(res, f.key, f.name, req.headers.range);
}
export async function poQuoteFile(req: Request & { user?: AuthPayload }, res: Response) {
  const f = await requests.poQuoteFile(ws(req), req.params.id);
  res.setHeader('Cache-Control', 'private, no-store');
  await sendStoredFile(res, f.key, f.name, req.headers.range);
}
