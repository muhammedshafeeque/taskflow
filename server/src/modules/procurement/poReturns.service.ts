/**
 * AUT-331: what follows rejected items. A partly received PO can be closed short for what was accepted; rejected
 * items go back to the vendor on a return (RTV-…); a vendor credit can be raised from the return and is applied to the
 * PO's open bills, oldest first.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { logAudit } from '../auditLogs/logAudit';
import { roundMoney } from '../../shared/money';
import { BillingNumberCounter } from '../billing/models/billingNumberCounter.model';
import { VendorBill } from '../ledger/ledger.models';
import { applyVendorCredit, createVendorCredit } from '../ledger/payablesExtra.service';
import { PurchaseOrder } from './models/purchaseOrder.model';
import { lineReceivedQty, poTaxRate } from './poBillMatch';

type Ws = string | null | undefined;
const q4 = (n: number) => Math.round(n * 10000) / 10000;
const oid = (id: unknown) => new mongoose.Types.ObjectId(String(id));

async function loadPo(ws: Ws, id: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Purchase order not found');
  const po = await PurchaseOrder.findOne({ _id: id, taskflowOrganizationId: orgOid });
  if (!po) throw new ApiError(404, 'Purchase order not found');
  return { po, orgOid };
}

/** Closes a partly received PO for what was accepted: what is still outstanding on each line is cancelled. */
export async function closePurchaseOrderShort(ws: Ws, id: string, input: { reason?: unknown }, userId?: string) {
  const { po } = await loadPo(ws, id);
  const reason = String(input.reason ?? '').trim().slice(0, 300);
  if (!reason) throw new ApiError(400, 'Say why the PO is closed short, such as "vendor won\u2019t replace the rejected items"');
  if (po.status !== 'partially_received') throw new ApiError(400, `Only a partly received PO can be closed short. ${po.poNumber} is ${po.status.replace(/_/g, ' ')}`);
  const cancelled: Array<{ line: number; qty: number }> = [];
  po.lines.forEach((l, i) => {
    const open = q4(Number(l.quantity ?? 0) - lineReceivedQty(po, l));
    if (open > 0) {
      l.cancelledQty = open;
      cancelled.push({ line: i, qty: open });
    }
  });
  po.markModified('lines');
  po.status = 'received';
  po.receivedDate = new Date();
  po.closedShort = { reason, at: new Date(), ...(userId && mongoose.isValidObjectId(userId) ? { by: oid(userId) } : {}) };
  po.increment();
  await po.save();
  logAudit({ userId: userId ?? '', action: 'procurement.po.closed_short', resourceType: 'purchase_order', resourceId: String(po._id), meta: { poNumber: po.poNumber, reason, cancelled } });
  return po.toObject();
}

/** Sends rejected items back to the vendor. Only items rejected on a delivery and not sent back yet can go. */
export async function returnToVendor(ws: Ws, id: string, input: { lines?: unknown; reason?: unknown; reference?: unknown; date?: unknown }, userId?: string) {
  const { po, orgOid } = await loadPo(ws, id);
  const reason = String(input.reason ?? '').trim().slice(0, 300);
  if (!reason) throw new ApiError(400, 'Give a reason for the return');
  if (!Array.isArray(input.lines) || !input.lines.length) throw new ApiError(400, 'Choose the lines and quantities going back');
  const lines = (input.lines as Array<{ lineIndex?: unknown; qty?: unknown }>).map((r) => {
    const lineIndex = Number(r.lineIndex);
    const line = po.lines[lineIndex];
    if (!Number.isInteger(lineIndex) || !line) throw new ApiError(400, 'Unknown line on the PO');
    const qty = q4(Number(r.qty));
    if (!(qty > 0)) throw new ApiError(400, `${line.description}: give a quantity to return`);
    const left = q4((line.rejectedQty ?? 0) - (line.returnedQty ?? 0));
    if (qty > left + 1e-9) throw new ApiError(400, `${line.description}: only ${left} rejected item${left === 1 ? ' is' : 's are'} left to return`);
    return { lineIndex, qty, unitPrice: Number(line.unitPrice ?? 0) };
  });
  if (new Set(lines.map((l) => l.lineIndex)).size !== lines.length) throw new ApiError(400, 'List each line once');
  for (const l of lines) po.lines[l.lineIndex].returnedQty = q4((po.lines[l.lineIndex].returnedQty ?? 0) + l.qty);
  po.markModified('lines');
  const tax = poTaxRate(po);
  const net = lines.reduce((t, l) => t + l.qty * l.unitPrice, 0);
  const amount = roundMoney(net * (1 + tax / 100), po.currency);
  const c = await BillingNumberCounter.findOneAndUpdate({ taskflowOrganizationId: orgOid, scope: 'vendor_return' }, { $inc: { seq: 1 } }, { new: true, upsert: true }).lean();
  const number = `RTV-${String(c!.seq).padStart(5, '0')}`;
  const date = input.date ? new Date(String(input.date)) : new Date();
  if (Number.isNaN(date.getTime())) throw new ApiError(400, 'The return date is not a date');
  po.returns = [...(po.returns ?? []), { number, date, reason, ...(input.reference ? { reference: String(input.reference).trim().slice(0, 80) } : {}), lines, amount, ...(userId && mongoose.isValidObjectId(userId) ? { createdBy: oid(userId) } : {}) } as never];
  po.increment();
  try {
    await po.save();
  } catch (err) {
    if ((err as { name?: string }).name === 'VersionError') throw new ApiError(409, `${po.poNumber} was changed at the same moment. Reload it and try again`);
    throw err;
  }
  logAudit({ userId: userId ?? '', action: 'procurement.po.returned', resourceType: 'purchase_order', resourceId: String(po._id), meta: { poNumber: po.poNumber, number, amount, lines } });
  return po.returns!.find((r) => r.number === number)!;
}

/**
 * Raises a vendor credit for a return, once, and applies it to the PO's approved bills that still have something
 * owed, oldest first. What isn't used stays open on the credit for the vendor's next bill.
 */
export async function creditForReturn(ws: Ws, id: string, returnId: string, userId: string) {
  const { po, orgOid } = await loadPo(ws, id);
  const ret = (po.returns ?? []).find((r) => String(r._id) === String(returnId));
  if (!ret) throw new ApiError(404, 'Return not found');
  if (ret.vendorCreditId) throw new ApiError(409, `${ret.number} already has a vendor credit`);
  if (!(ret.amount > 0)) throw new ApiError(400, `${ret.number} has no value to credit`);
  // Claim the return first, so two clicks can't make two credits.
  const claimed = await PurchaseOrder.updateOne(
    { _id: po._id, returns: { $elemMatch: { _id: ret._id, vendorCreditId: { $exists: false } } } },
    { $set: { 'returns.$.vendorCreditId': new mongoose.Types.ObjectId() } }
  );
  if (!claimed.modifiedCount) throw new ApiError(409, `${ret.number} already has a vendor credit`);
  let credit;
  try {
    credit = await createVendorCredit(
      String(orgOid),
      { vendorAccountId: String(po.vendorAccountId), currency: po.currency, amount: ret.amount, date: ret.date, vendorCreditRef: ret.reference || ret.number, reason: `Return ${ret.number} on ${po.poNumber}: ${ret.reason}` },
      userId
    );
  } catch (err) {
    await PurchaseOrder.updateOne({ _id: po._id, 'returns._id': ret._id }, { $unset: { 'returns.$.vendorCreditId': 1 } });
    throw err;
  }
  const creditId = String((credit as { _id: unknown })._id);
  await PurchaseOrder.updateOne({ _id: po._id, 'returns._id': ret._id }, { $set: { 'returns.$.vendorCreditId': oid(creditId) } });
  const bills = await VendorBill.find({ taskflowOrganizationId: orgOid, purchaseOrderId: po._id, status: 'approved', currency: po.currency }).sort({ billDate: 1, createdAt: 1 }).lean();
  const applied: Array<{ bill: string; amount: number }> = [];
  let left = ret.amount;
  for (const b of bills) {
    const owed = roundMoney(b.total - b.amountPaid - (b.amountCredited ?? 0), b.currency);
    const amount = roundMoney(Math.min(owed, left), po.currency);
    if (!(amount > 0)) continue;
    await applyVendorCredit(String(orgOid), creditId, { billId: String(b._id), amount }, userId);
    applied.push({ bill: b.number, amount });
    left = roundMoney(left - amount, po.currency);
    if (!(left > 0)) break;
  }
  logAudit({ userId, action: 'procurement.po.return_credited', resourceType: 'purchase_order', resourceId: String(po._id), meta: { poNumber: po.poNumber, return: ret.number, creditId, applied } });
  return { creditId, number: (credit as { number?: string }).number, amount: ret.amount, applied, leftOpen: left };
}
