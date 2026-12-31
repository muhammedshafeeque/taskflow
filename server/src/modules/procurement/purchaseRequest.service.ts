/**
 * Purchase requests (AUT-201): anyone raises one from Me (the item, why, the project, a rough cost). Procurement can
 * record vendor quotes, choose one with a reason, and turn the request into a draft PO, or turn it down with a reason.
 * The requester follows it from Me, through to the PO's own status.
 */
import { saveUpload } from '../uploads/files.service';
import { removeStoredObject } from '../../services/storage';
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { Project } from '../projects/project.model';
import { HrmsEmployee } from '../hrms/models/hrmsEmployee.model';
import { baseCurrencyFor } from '../ledger/ledger.service';
import { nextWorkspaceNumber } from '../billing/workspaceNumber';
import { logAudit } from '../auditLogs/logAudit';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { usersWithPermission } from '../auth/usersWithPermission';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { PurchaseRequest, type IPurchaseRequest, type PurchaseRequestStatus } from './models/purchaseRequest.model';
import { assertVendorUsable } from './vendorProfile.service';
import { createPurchaseOrder } from './procurement.service';

type Oid = mongoose.Types.ObjectId;
const P = TASK_FLOW_PERMISSIONS.TASKFLOW.PROCUREMENT;
const r2 = (n: number) => Math.round(n * 100) / 100;
const text = (v: unknown, max: number) => (v === undefined || v === null ? '' : String(v).trim().slice(0, max));
const oidOf = (id?: string) => (id && mongoose.isValidObjectId(id) ? new mongoose.Types.ObjectId(id) : undefined);

function money(v: unknown, label: string): number {
  if (v === undefined || v === null || v === '') return 0;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new ApiError(400, `${label} must be 0 or more`);
  return r2(n);
}

function optionalDate(v: unknown, label: string): Date | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const d = new Date(String(v));
  if (Number.isNaN(d.getTime())) throw new ApiError(400, `Invalid ${label}`);
  return d;
}

const POPULATE = [
  { path: 'requestedBy', select: 'name email' },
  { path: 'projectId', select: 'name key' },
  { path: 'quotes.vendorAccountId', select: 'name' },
  { path: 'quotes.addedBy', select: 'name' },
  { path: 'chosenBy', select: 'name' },
  { path: 'decidedBy', select: 'name' },
  { path: 'purchaseOrderId', select: 'poNumber status total currency orderedDate receivedDate sentToVendorAt' },
];

async function load(orgOid: Oid, id: string) {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Purchase request not found');
  const pr = await PurchaseRequest.findOne({ _id: id, taskflowOrganizationId: orgOid });
  if (!pr) throw new ApiError(404, 'Purchase request not found');
  return pr;
}

const view = async (id: unknown) => {
  const pr = await PurchaseRequest.findById(id).populate(POPULATE).lean();
  // A quote's file shows by name; where it is stored stays on the server (AUT-334).
  if (pr) pr.quotes = pr.quotes.map((q) => (q.file ? { ...q, file: { originalName: q.file.originalName, mimeType: q.file.mimeType, size: q.file.size } } : q)) as never;
  return pr;
};

function step(pr: IPurchaseRequest, status: PurchaseRequestStatus, by?: string, note?: string) {
  pr.status = status;
  pr.history.push({ status, at: new Date(), ...(oidOf(by) ? { by: oidOf(by) } : {}), ...(note ? { note: note.slice(0, 1000) } : {}) });
}

function tellRequester(pr: IPurchaseRequest, title: string, body: string) {
  void notifyUser({ userId: String(pr.requestedBy), eventKey: 'approval_decided', title, body, link: '/me?tab=purchases' }).catch(() => undefined);
}

// ── From Me ──────────────────────────────────────────────────────────────────

/** Raise a request to buy something. Anyone with self-service may. */
export async function createRequest(workspaceId: string | null | undefined, userId: string, input: Record<string, unknown>) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const item = text(input.item, 200);
  const reason = text(input.reason, 2000);
  if (!item) throw new ApiError(400, 'Say what you need');
  if (!reason) throw new ApiError(400, 'Say why it is needed');
  const quantity = input.quantity === undefined || input.quantity === '' ? 1 : Number(input.quantity);
  if (!Number.isFinite(quantity) || quantity <= 0) throw new ApiError(400, 'Quantity must be more than 0');
  const estimatedCost = money(input.estimatedCost, 'Rough cost');
  const currency = text(input.currency, 3).toUpperCase() || (await baseCurrencyFor(orgOid)) || 'USD';
  if (!/^[A-Z]{3}$/.test(currency)) throw new ApiError(400, 'Give a 3-letter currency code');
  let projectId: Oid | undefined;
  if (input.projectId) {
    if (!mongoose.isValidObjectId(String(input.projectId))) throw new ApiError(400, 'Invalid project');
    const p = await Project.findOne({ _id: input.projectId, taskflowOrganizationId: orgOid }).select('_id').lean();
    if (!p) throw new ApiError(400, 'Project was not found in this workspace');
    projectId = p._id as Oid;
  }
  // Their own department unless they say another.
  const employee = await HrmsEmployee.findOne({ taskflowOrganizationId: orgOid, userId }).select('department').lean();
  const department = text(input.department, 120) || employee?.department || undefined;
  const number = await nextWorkspaceNumber(orgOid, { model: PurchaseRequest, field: 'number', kind: 'purchase_request', prefix: 'PR-', padding: 4, label: 'purchase request' });
  const pr = await PurchaseRequest.create({
    taskflowOrganizationId: orgOid,
    number,
    requestedBy: userId,
    item,
    reason,
    details: text(input.details, 4000) || undefined,
    quantity,
    estimatedCost,
    currency,
    projectId,
    department,
    neededBy: optionalDate(input.neededBy, 'needed-by date'),
    status: 'submitted',
    history: [{ status: 'submitted', at: new Date(), by: userId }],
  });
  logAudit({ userId, action: 'procurement.request.created', resourceType: 'purchase_request', resourceId: String(pr._id), meta: { number, item, estimatedCost, currency } });
  // Let the people who raise POs know.
  try {
    const buyers = new Set([...(await usersWithPermission(P.PO.CREATE, orgId)), ...(await usersWithPermission(P.PO.MANAGE, orgId))]);
    buyers.delete(userId);
    for (const b of buyers) void notifyUser({ userId: b, eventKey: 'approval_requested', title: `Purchase request ${number}`, body: `${item}: ${reason}`.slice(0, 300), link: '/procurement/requests' }).catch(() => undefined);
  } catch {
    // Notifications are best effort.
  }
  return view(pr._id);
}

/** The requests I raised, with how each PO is getting on. */
export async function myRequests(workspaceId: string | null | undefined, userId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  return PurchaseRequest.find({ taskflowOrganizationId: orgOid, requestedBy: userId })
    .select('-quotes.notes -quotes.addedBy -quotes.file.key')
    .populate(POPULATE)
    .sort({ createdAt: -1 })
    .lean();
}

/** Withdraw my own request, while it hasn't become a PO. */
export async function cancelMyRequest(workspaceId: string | null | undefined, userId: string, id: string, input: Record<string, unknown>) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const pr = await load(orgOid, id);
  if (String(pr.requestedBy) !== userId) throw new ApiError(404, 'Purchase request not found');
  if (pr.status !== 'submitted' && pr.status !== 'quoting') throw new ApiError(400, `${pr.number} is ${pr.status} and can't be withdrawn`);
  step(pr, 'cancelled', userId, text(input.reason, 500) || undefined);
  await pr.save();
  logAudit({ userId, action: 'procurement.request.cancelled', resourceType: 'purchase_request', resourceId: String(pr._id), meta: { number: pr.number } });
  return view(pr._id);
}

// ── For procurement ──────────────────────────────────────────────────────────

export async function listRequests(workspaceId: string | null | undefined, query: { status?: string } = {}) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid };
  if (query.status) filter.status = String(query.status);
  return PurchaseRequest.find(filter).select('-quotes.file.key').populate(POPULATE).sort({ createdAt: -1 }).lean();
}

export async function getRequest(workspaceId: string | null | undefined, id: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const pr = await load(orgOid, id);
  return view(pr._id);
}

const open = (pr: IPurchaseRequest) => {
  if (pr.status !== 'submitted' && pr.status !== 'quoting') throw new ApiError(400, `${pr.number} is ${pr.status}`);
};

/** Record a vendor's quote for the request. */
export async function addQuote(workspaceId: string | null | undefined, id: string, input: Record<string, unknown>, userId?: string, file?: { buffer: Buffer; originalName: string; mimeType: string }) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const pr = await load(orgOid, id);
  open(pr);
  if (!mongoose.isValidObjectId(String(input.vendorAccountId ?? ''))) throw new ApiError(400, 'Choose the vendor');
  const vendor = await CrmAccount.findOne({ _id: input.vendorAccountId, taskflowOrganizationId: orgOid }).select('_id name').lean();
  if (!vendor) throw new ApiError(400, 'Vendor was not found in this workspace');
  const amount = money(input.amount, 'Quoted amount');
  if (!amount) throw new ApiError(400, 'Give the quoted amount');
  const currency = text(input.currency, 3).toUpperCase() || pr.currency;
  if (!/^[A-Z]{3}$/.test(currency)) throw new ApiError(400, 'Give a 3-letter currency code');
  const leadTimeDays = input.leadTimeDays === undefined || input.leadTimeDays === '' ? undefined : Number(input.leadTimeDays);
  if (leadTimeDays !== undefined && (!Number.isInteger(leadTimeDays) || leadTimeDays < 0)) throw new ApiError(400, 'Lead time is a whole number of days');
  // The vendor's quote document, with the same upload checks and storage as vendor documents (AUT-334).
  const saved = file?.buffer?.length ? await saveUpload(file) : null;
  pr.quotes.push({
    ...(saved ? { file: { key: saved.key, originalName: saved.originalName, mimeType: saved.mimeType, size: saved.size } } : {}),
    vendorAccountId: vendor._id,
    amount,
    currency,
    validUntil: optionalDate(input.validUntil, 'valid-until date'),
    ...(leadTimeDays !== undefined ? { leadTimeDays } : {}),
    reference: text(input.reference, 80) || undefined,
    notes: text(input.notes, 1000) || undefined,
    ...(oidOf(userId) ? { addedBy: oidOf(userId) } : {}),
    addedAt: new Date(),
  } as never);
  if (pr.status === 'submitted') {
    step(pr, 'quoting', userId);
    tellRequester(pr, `${pr.number}: collecting quotes`, `Procurement is getting quotes for ${pr.item}.`);
  }
  await pr.save();
  logAudit({ userId, action: 'procurement.request.quote_added', resourceType: 'purchase_request', resourceId: String(pr._id), meta: { number: pr.number, vendor: vendor.name, amount, currency } });
  return view(pr._id);
}

export async function removeQuote(workspaceId: string | null | undefined, id: string, quoteId: string, userId?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const pr = await load(orgOid, id);
  open(pr);
  const q = pr.quotes.find((x) => String(x._id) === quoteId);
  if (!q) throw new ApiError(404, 'Quote not found');
  pr.quotes = pr.quotes.filter((x) => String(x._id) !== quoteId) as never;
  if (pr.chosenQuoteId && String(pr.chosenQuoteId) === quoteId) {
    pr.chosenQuoteId = undefined;
    pr.choiceReason = undefined;
  }
  await pr.save();
  if (q.file?.key) await removeStoredObject(q.file.key).catch(() => undefined);
  logAudit({ userId, action: 'procurement.request.quote_removed', resourceType: 'purchase_request', resourceId: String(pr._id), meta: { number: pr.number, amount: q.amount } });
  return view(pr._id);
}

/** Choose the quote to buy from, with the reason (always kept, and needed most when it isn't the cheapest). */
export async function chooseQuote(workspaceId: string | null | undefined, id: string, input: Record<string, unknown>, userId?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const pr = await load(orgOid, id);
  open(pr);
  const q = pr.quotes.find((x) => String(x._id) === String(input.quoteId ?? ''));
  if (!q) throw new ApiError(404, 'Quote not found');
  const reason = text(input.reason, 1000);
  if (!reason) throw new ApiError(400, 'Say why this quote was chosen');
  pr.chosenQuoteId = q._id;
  pr.choiceReason = reason;
  if (oidOf(userId)) pr.chosenBy = oidOf(userId);
  await pr.save();
  const cheapest = Math.min(...pr.quotes.filter((x) => x.currency === q.currency).map((x) => x.amount));
  logAudit({ userId, action: 'procurement.request.quote_chosen', resourceType: 'purchase_request', resourceId: String(pr._id), meta: { number: pr.number, amount: q.amount, cheapest, reason } });
  return view(pr._id);
}

export async function rejectRequest(workspaceId: string | null | undefined, id: string, input: Record<string, unknown>, userId?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const pr = await load(orgOid, id);
  open(pr);
  const reason = text(input.reason, 1000);
  if (!reason) throw new ApiError(400, 'Give a reason for turning the request down');
  pr.rejectReason = reason;
  if (oidOf(userId)) pr.decidedBy = oidOf(userId);
  pr.decidedAt = new Date();
  step(pr, 'rejected', userId, reason);
  await pr.save();
  tellRequester(pr, `${pr.number} was turned down`, reason);
  logAudit({ userId, action: 'procurement.request.rejected', resourceType: 'purchase_request', resourceId: String(pr._id), meta: { number: pr.number, reason } });
  return view(pr._id);
}

/**
 * Turn the request into a draft PO: to the chosen quote's vendor at its price, or to the vendor and price given here.
 * The PO keeps the project and department, so it is checked against their budgets when it goes for approval.
 */
export async function convertToPo(workspaceId: string | null | undefined, id: string, input: Record<string, unknown>, userId?: string) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const pr = await load(orgOid, id);
  open(pr);
  const chosen = pr.chosenQuoteId ? pr.quotes.find((q) => q._id.equals(pr.chosenQuoteId!)) : undefined;
  if (pr.quotes.length > 0 && !chosen) throw new ApiError(400, 'Choose one of the quotes, with a reason, before raising the PO');
  const vendorAccountId = chosen ? String(chosen.vendorAccountId) : String(input.vendorAccountId ?? '');
  if (!mongoose.isValidObjectId(vendorAccountId)) throw new ApiError(400, 'Choose the vendor for the PO');
  await assertVendorUsable(orgOid, vendorAccountId, 'po');
  const total = chosen ? chosen.amount : money(input.unitPrice, 'Unit price') * pr.quantity || pr.estimatedCost;
  const unitPrice = r2(total / (pr.quantity || 1));
  // Claim the request first, so two people can't both raise a PO from it.
  const claimed = await PurchaseRequest.updateOne({ _id: pr._id, status: pr.status, purchaseOrderId: { $exists: false } }, { $set: { status: 'converted' } });
  if (!claimed.modifiedCount) throw new ApiError(409, `${pr.number} was changed at the same moment. Reload it`);
  let po: { _id: Oid; poNumber?: string } | null;
  try {
    po = (await createPurchaseOrder(
      orgId,
      {
        title: text(input.title, 200) || pr.item,
        vendorAccountId,
        category: input.category ?? 'hardware',
        currency: chosen?.currency ?? pr.currency,
        lines: [{ description: pr.item, quantity: pr.quantity, unitPrice }],
        projectId: pr.projectId ? String(pr.projectId) : undefined,
        department: pr.department,
        expectedDate: pr.neededBy,
        purchaseRequestId: String(pr._id),
        notes: [`From purchase request ${pr.number}: ${pr.reason}`, chosen?.reference ? `Quote ${chosen.reference}` : ''].filter(Boolean).join('\n'),
      },
      userId
    )) as unknown as { _id: Oid; poNumber?: string } | null;
  } catch (err) {
    await PurchaseRequest.updateOne({ _id: pr._id }, { $set: { status: pr.status } });
    throw err;
  }
  const fresh = await load(orgOid, id);
  if (po) fresh.purchaseOrderId = po._id;
  if (oidOf(userId)) fresh.decidedBy = oidOf(userId);
  fresh.decidedAt = new Date();
  step(fresh, 'converted', userId, `PO ${po?.poNumber ?? ''}`.trim());
  await fresh.save();
  tellRequester(fresh, `${fresh.number} is being ordered`, `Purchase order ${po?.poNumber ?? ''} was raised for ${fresh.item}.`);
  logAudit({ userId, action: 'procurement.request.converted', resourceType: 'purchase_request', resourceId: String(fresh._id), meta: { number: fresh.number, poNumber: po?.poNumber } });
  return view(fresh._id);
}

/** A quote's file, for the request page and the PO raised from it (AUT-334). */
export async function quoteFile(workspaceId: string | null | undefined, id: string, quoteId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const pr = await load(orgOid, id);
  const q = pr.quotes.find((x) => String(x._id) === quoteId);
  if (!q?.file?.key) throw new ApiError(404, 'This quote has no file');
  return { key: q.file.key, name: q.file.originalName };
}

/** The chosen quote's file of the request a PO was raised from. */
export async function poQuoteFile(workspaceId: string | null | undefined, poId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const { PurchaseOrder } = await import('./models/purchaseOrder.model');
  const po = mongoose.isValidObjectId(poId) ? await PurchaseOrder.findOne({ _id: poId, taskflowOrganizationId: orgOid }).select('purchaseRequestId').lean() : null;
  if (!po?.purchaseRequestId) throw new ApiError(404, 'This PO was not raised from a purchase request');
  const pr = await load(orgOid, String(po.purchaseRequestId));
  if (!pr.chosenQuoteId) throw new ApiError(404, 'No quote was chosen for this PO');
  return quoteFile(workspaceId, String(pr._id), String(pr.chosenQuoteId));
}
