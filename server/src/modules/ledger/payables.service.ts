import { assertOpeningItemEdit } from './openingItems';
import crypto from 'crypto';
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { BillingInvoice } from '../billing/models/billingInvoice.model';
import { PurchaseOrder } from '../procurement/models/purchaseOrder.model';
import {
  assertBillablePo,
  billMatchExceptions,
  billMatchSettings,
  billedOnPo,
  bumpPoBillingRev,
  linkBillLines,
  poTaxRate,
  remainingBillLines,
  type MatchedBillLine,
} from '../procurement/poBillMatch';
import { assertVendorUsable, vendorPaymentTermsDays } from '../procurement/vendorProfile.service';
import { BILL_PAYMENT_METHODS, BankAccount, BankTransaction, CreditNote, JournalEntry, LedgerAccount, VendorBill } from './ledger.models';
import { parseDay } from './ledgerPeriods';
import { autoPost, getAccountsSettings, postBill, postBillPayment, postCreditNote, voidSourceEntries, type PaidVia } from './ledger.service';
import { emitWorkspaceEvent } from '../webhooks/workspaceEvents';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';
import { logAudit } from '../auditLogs/logAudit';
import { nextWorkspaceNumber } from '../billing/workspaceNumber';
import { cancelForRecord, canDecideRecord, decideForRecord, isApprovalChainEnabled, submitForApproval } from '../approvals/approvals.service';
import { currencyFor } from '../core/baseCurrency';
import { roundMoney } from '../../shared/money';

const BILL = TASK_FLOW_PERMISSIONS.TASKFLOW.ACCOUNTS.BILL;
/** Who is acting on a bill, and with which rights (AUT-161). */
export type BillActor = { userId: string; permissions?: string[] };
const can = (actor: BillActor, perm: string) => userHasPermission(actor.permissions ?? [], perm);

// Amounts in the bill's (or bank's) currency's own decimal places (AUT-359); 2 when none is given.
const round2 = (n: number, currency?: string | null) => roundMoney(n, currency);
const oid = (id: string) => new mongoose.Types.ObjectId(id);
type Ws = string | null | undefined;

// ── Vendor bills ─────────────────────────────────────────────────────────

/** `defaultTaxRate`: for a line that gives none, e.g. the PO's tax on a bill made from it (AUT-198). */
function normalizeBillLines(lines: unknown, defaultTaxRate = 0, currency?: string | null) {
  if (!Array.isArray(lines) || !lines.length) throw new ApiError(400, 'Add at least one line');
  return lines.map((raw: Record<string, unknown>) => {
    const quantity = Number(raw.quantity ?? 1);
    const unitPrice = Number(raw.unitPrice ?? 0);
    const taxRate = raw.taxRate === undefined || raw.taxRate === null || raw.taxRate === '' ? defaultTaxRate : Number(raw.taxRate);
    if (!Number.isFinite(quantity) || quantity < 0 || !Number.isFinite(unitPrice) || unitPrice < 0 || !Number.isFinite(taxRate) || taxRate < 0) {
      throw new ApiError(400, 'Bill line quantity, price and tax must be numbers of 0 or more');
    }
    const base = round2(quantity * unitPrice, currency);
    const poLine = raw.purchaseOrderLine === undefined || raw.purchaseOrderLine === null || raw.purchaseOrderLine === '' ? undefined : Number(raw.purchaseOrderLine);
    return {
      description: String(raw.description ?? '').slice(0, 300) || 'Item',
      quantity,
      unitPrice,
      taxRate,
      amount: round2(base + (base * taxRate) / 100, currency),
      accountId: raw.accountId && mongoose.Types.ObjectId.isValid(String(raw.accountId)) ? oid(String(raw.accountId)) : undefined,
      ...(poLine !== undefined ? { purchaseOrderLine: poLine } : {}),
    } as MatchedBillLine & { accountId?: mongoose.Types.ObjectId };
  });
}

type PoDoc = InstanceType<typeof PurchaseOrder>;

/**
 * Check bill lines against the PO (AUT-198): ties them to PO lines and works out how far over what was ordered or
 * received they go. Over the tolerance, the bill is refused, or kept with the differences listed for an approver.
 */
async function matchAgainstPo(orgOid: mongoose.Types.ObjectId, po: PoDoc, lines: ReturnType<typeof normalizeBillLines>, excludeBillId?: unknown) {
  const settings = await billMatchSettings(orgOid);
  const linked = linkBillLines(po, lines);
  const already = await billedOnPo(orgOid, po._id, excludeBillId);
  const exceptions = billMatchExceptions(po, settings, already, linked);
  if (exceptions.length && settings.overAction === 'block') {
    throw new ApiError(409, `This bill goes over purchase order ${po.poNumber}: ${exceptions.join('; ')}`);
  }
  return { lines: linked as typeof lines, exceptions, rev: Number(po.billingRev ?? 0) };
}

export function billTotals(lines: Array<{ quantity: number; unitPrice: number; taxRate: number; amount: number }>, currency?: string | null) {
  const subtotal = round2(lines.reduce((s, l) => s + l.quantity * l.unitPrice, 0), currency);
  const total = round2(lines.reduce((s, l) => s + l.amount, 0), currency);
  return { subtotal, taxTotal: round2(total - subtotal, currency), total };
}

export async function listBills(ws: Ws, query: { status?: string; vendorAccountId?: string }) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid };
  if (query.status) filter.status = query.status;
  if (query.vendorAccountId) filter.vendorAccountId = query.vendorAccountId;
  return VendorBill.find(filter).populate('vendorAccountId', 'name').populate('purchaseOrderId', 'poNumber').sort({ billDate: -1 }).limit(300).lean();
}

export async function createBill(ws: Ws, input: Record<string, unknown>, userId: string) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  let lines: ReturnType<typeof normalizeBillLines>;
  let vendor = input.vendorAccountId ? String(input.vendorAccountId) : '';
  let currency = input.currency ? String(input.currency) : undefined;
  let po: InstanceType<typeof PurchaseOrder> | null = null;
  let match: Awaited<ReturnType<typeof matchAgainstPo>> | null = null;
  if (input.purchaseOrderId) {
    // Bill from a PO (AUT-198): only an approved, ordered or received one, for its vendor and in its currency.
    po = mongoose.isValidObjectId(String(input.purchaseOrderId)) ? await PurchaseOrder.findOne({ _id: input.purchaseOrderId, taskflowOrganizationId: orgOid }) : null;
    if (!po) throw new ApiError(404, 'Purchase order not found');
    assertBillablePo(po);
    if (vendor && vendor !== String(po.vendorAccountId)) throw new ApiError(400, `The bill's vendor must be the vendor on ${po.poNumber}`);
    vendor = String(po.vendorAccountId);
    if (currency && currency.trim().toUpperCase() !== String(po.currency).toUpperCase()) throw new ApiError(400, `${po.poNumber} is in ${po.currency}, so its bills are too`);
    currency = po.currency;
  }
  // The currency first, so lines are worked out in its decimal places (AUT-359).
  const billCurrency = await currencyFor(orgOid, currency);
  if (Array.isArray(input.lines) && input.lines.length) lines = normalizeBillLines(input.lines, po ? poTaxRate(po) : 0, billCurrency);
  else if (po) {
    // Copy what is still to bill on each PO line, with the PO's tax.
    const remaining = remainingBillLines(po, await billMatchSettings(orgOid), await billedOnPo(orgOid, po._id));
    if (!remaining.length) throw new ApiError(400, `Nothing is left to bill on ${po.poNumber}`);
    lines = normalizeBillLines(remaining, 0, billCurrency);
  } else throw new ApiError(400, 'Add at least one line');
  if (!vendor) throw new ApiError(400, 'Vendor is required');
  if (!mongoose.isValidObjectId(vendor)) throw new ApiError(400, 'Unknown vendor');
  // A deactivated vendor, or one still waiting for approval, can't be billed (AUT-200).
  await assertVendorUsable(orgOid, vendor, 'bill');
  if (po) {
    match = await matchAgainstPo(orgOid, po, lines);
    lines = match.lines;
  }
  const s = await getAccountsSettings(orgId);
  const number = await nextWorkspaceNumber(orgOid, { model: VendorBill, field: 'number', kind: 'vendor_bill', prefix: s.billNumberPrefix, padding: 5, label: 'bill' });
  const billDate = input.billDate ? new Date(String(input.billDate)) : new Date();
  const bill = await VendorBill.create({
    taskflowOrganizationId: orgOid,
    number,
    vendorBillRef: input.vendorBillRef ? String(input.vendorBillRef).slice(0, 60) : undefined,
    vendorAccountId: oid(vendor),
    purchaseOrderId: po?._id,
    projectId: input.projectId && mongoose.Types.ObjectId.isValid(String(input.projectId)) ? oid(String(input.projectId)) : po?.projectId,
    billDate,
    // Without a due date, the vendor's payment terms decide it, else 30 days (AUT-200).
    dueDate: input.dueDate ? new Date(String(input.dueDate)) : new Date(billDate.getTime() + (await vendorPaymentTermsDays(orgOid, vendor)) * 86_400_000),
    currency: billCurrency,
    lines,
    ...billTotals(lines, billCurrency),
    attachmentUrls: Array.isArray(input.attachmentUrls) ? input.attachmentUrls.map(String).slice(0, 10) : [],
    notes: input.notes ? String(input.notes).slice(0, 2000) : undefined,
    createdBy: oid(userId),
    ...(match?.exceptions.length ? { matchExceptions: match.exceptions } : {}),
  });
  if (po && match && !(await bumpPoBillingRev(po._id, match.rev))) {
    // Another bill on the same PO was saved at the same moment: undo this one so the check runs again.
    await VendorBill.deleteOne({ _id: bill._id });
    throw new ApiError(409, `Another bill on ${po.poNumber} was saved at the same moment. Check the PO and save this bill again`);
  }
  if (match?.exceptions.length) {
    logAudit({ userId, action: 'accounts.bill.po_mismatch', resourceType: 'vendor_bill', resourceId: String(bill._id), meta: { number, poNumber: po?.poNumber, exceptions: match.exceptions } });
  }
  return bill.toObject();
}

/** Check a bill on a PO again before approving it, since other bills may have been added since (AUT-198). */
/** How a bill stands against its purchase order right now: what goes over it, and whether that blocks or holds (AUT-198). */
async function poCheck(orgId: string, bill: { _id: unknown; purchaseOrderId?: unknown; lines?: unknown }) {
  if (!bill.purchaseOrderId) return null;
  const orgOid = toOrgOid(orgId);
  const po = await PurchaseOrder.findOne({ _id: bill.purchaseOrderId, taskflowOrganizationId: orgOid });
  if (!po) return null;
  const settings = await billMatchSettings(orgOid);
  const exceptions = billMatchExceptions(po, settings, await billedOnPo(orgOid, po._id, bill._id as mongoose.Types.ObjectId), linkBillLines(po, bill.lines as unknown as MatchedBillLine[]));
  return { po, settings, exceptions };
}

/** How long an approver's "accept the differences" counts for their decision through a bill approval chain. */
const ACCEPT_FOR_MS = 10 * 60 * 1000;

/**
 * The bill approval chain's check before each approval (AUT-329), from the bill page or from Approvals: the bill is
 * checked against its PO again, since other bills may have been added to it since it was sent. Over the PO is refused
 * when the settings block; when they hold, the approver must have accepted these same differences on the bill just now.
 */
export async function assertBillApprovableByChain(orgId: string, id: string, userId: string) {
  const bill = await VendorBill.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) }).lean();
  if (!bill) return;
  const check = await poCheck(orgId, bill);
  if (!check?.exceptions.length) return;
  const { po, settings, exceptions } = check;
  if (settings.overAction === 'block') throw new ApiError(409, `This bill goes over purchase order ${po.poNumber}: ${exceptions.join('; ')}`);
  const accepted =
    bill.matchAcceptedBy &&
    String(bill.matchAcceptedBy) === userId &&
    bill.matchAcceptedAt &&
    Date.now() - new Date(bill.matchAcceptedAt).getTime() < ACCEPT_FOR_MS &&
    JSON.stringify(bill.matchExceptions ?? []) === JSON.stringify(exceptions);
  if (!accepted) {
    await VendorBill.updateOne({ _id: bill._id }, { $set: { matchExceptions: exceptions } });
    throw new ApiError(409, `This bill goes over purchase order ${po.poNumber}: ${exceptions.join('; ')}. Approve it from the bill with "accept the differences" to go ahead`);
  }
}

async function recheckBeforeApproval(orgId: string, bill: InstanceType<typeof VendorBill>, input: Record<string, unknown>, userId: string) {
  const check = await poCheck(orgId, bill);
  if (!check) return;
  const { po, settings, exceptions } = check;
  bill.set('matchExceptions', exceptions.length ? exceptions : undefined);
  if (!exceptions.length) return;
  if (settings.overAction === 'block') throw new ApiError(409, `This bill goes over purchase order ${po.poNumber}: ${exceptions.join('; ')}`);
  if (input.acceptMatchExceptions !== true) {
    throw new ApiError(409, `This bill goes over purchase order ${po.poNumber}: ${exceptions.join('; ')}. Approve it with "accept the differences" to go ahead`);
  }
  bill.set('matchAcceptedBy', oid(userId));
  bill.set('matchAcceptedAt', new Date());
  logAudit({ userId, action: 'accounts.bill.po_mismatch_accepted', resourceType: 'vendor_bill', resourceId: String(bill._id), meta: { number: bill.number, poNumber: po.poNumber, exceptions } });
}

/**
 * Edit a draft bill, or move it on: draft → pending_approval (send for approval) → approved, back to draft, or void.
 * Entering, approving and paying are separate rights, and whoever entered a bill can't approve it (AUT-161). With a
 * bill approval chain turned on (Approvals → chains), the chain decides, with its amount levels and delegates.
 */
export async function updateBill(ws: Ws, id: string, input: Record<string, unknown>, actor: BillActor) {
  const orgId = requireWorkspaceId(ws);
  const { userId } = actor;
  const bill = await VendorBill.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) });
  if (!bill) throw new ApiError(404, 'Bill not found');
  assertOpeningItemEdit(bill, input, ['dueDate', 'notes', ...(input.status === bill.status ? ['status'] : [])]);
  const next = typeof input.status === 'string' && input.status !== bill.status ? input.status : null;
  const chain = await isApprovalChainEnabled(orgId, 'bill');
  const fresh = async (extra: Record<string, unknown> = {}) => ({ ...(await VendorBill.findById(bill._id).lean())!, ...extra });

  if (next === 'pending_approval') {
    if (!can(actor, BILL.MANAGE)) throw new ApiError(403, 'Sending a bill for approval needs the right to manage bills');
    if (bill.status !== 'draft') throw new ApiError(400, 'Only draft bills can be sent for approval');
    bill.status = 'pending_approval';
    bill.submittedBy = oid(userId);
    bill.submittedAt = new Date();
    await bill.save();
    if (chain) {
      try {
        await submitForApproval(orgId, 'bill', id, userId);
      } catch (err) {
        await VendorBill.updateOne({ _id: bill._id }, { $set: { status: 'draft' }, $unset: { submittedBy: '', submittedAt: '' } });
        throw err;
      }
    }
    logAudit({ userId, action: 'accounts.bill.submit', resourceType: 'vendor_bill', resourceId: id, meta: { number: bill.number, total: bill.total } });
    return fresh();
  }

  if (next === 'approved') {
    if (!can(actor, BILL.APPROVE)) throw new ApiError(403, 'Approving a bill needs the bill approve permission');
    if (bill.status !== 'draft' && bill.status !== 'pending_approval') throw new ApiError(400, `A ${bill.status} bill cannot be approved`);
    if (bill.createdBy && String(bill.createdBy) === userId) throw new ApiError(403, 'The person who entered a bill cannot approve it');
    if (chain) {
      if (bill.status === 'draft') throw new ApiError(400, 'Send the bill for approval first');
      // The PO is checked again at each approval (AUT-329); an approver who accepts the differences is recorded.
      await recheckBeforeApproval(orgId, bill, input, userId);
      await bill.save();
      const r = await decideForRecord(orgId, 'bill', id, actor, 'approve', typeof input.note === 'string' ? input.note : undefined);
      return fresh({ awaitingNextApproval: r.outcome === 'pending', approvalRequestId: String(r.request._id) });
    }
    if (bill.submittedBy && String(bill.submittedBy) === userId) throw new ApiError(403, 'You sent this bill for approval, so someone else must approve it');
    await recheckBeforeApproval(orgId, bill, input, userId);
    await approveBill(orgId, bill, userId);
    return fresh();
  }

  if (next === 'draft') {
    if (bill.status !== 'pending_approval') throw new ApiError(400, 'Only a bill waiting for approval can go back to draft');
    if (chain && userId && (await canDecideRecord(orgId, 'bill', id, userId))) {
      // An approver sending it back is a rejection.
      if (!can(actor, BILL.APPROVE)) throw new ApiError(403, 'Rejecting a bill needs the bill approve permission');
      await decideForRecord(orgId, 'bill', id, actor, 'reject', typeof input.note === 'string' ? input.note : undefined);
      return fresh();
    }
    if (!can(actor, BILL.MANAGE) && !can(actor, BILL.APPROVE)) throw new ApiError(403, 'Insufficient permissions');
    await cancelForRecord(orgId, 'bill', id, userId, 'Bill sent back to draft');
    bill.status = 'draft';
    bill.set('submittedBy', undefined);
    bill.set('submittedAt', undefined);
    await bill.save();
    logAudit({ userId, action: 'accounts.bill.return_to_draft', resourceType: 'vendor_bill', resourceId: id, meta: { number: bill.number } });
    return fresh();
  }

  if (next === 'void') {
    if (!can(actor, BILL.MANAGE)) throw new ApiError(403, 'Voiding a bill needs the right to manage bills');
    if (bill.amountPaid > 0) throw new ApiError(400, 'Cannot void a bill with payments');
    bill.status = 'void';
    await bill.save();
    await cancelForRecord(orgId, 'bill', id, userId, 'Bill voided');
    const reason = String(input.voidReason ?? '').trim().slice(0, 500);
    await voidSourceEntries(orgId, 'bill', id, `Bill ${bill.number} voided${reason ? `: ${reason}` : ''}`, userId);
    return bill.toObject();
  }
  if (next) throw new ApiError(400, `A bill cannot be moved to ${next} this way`);

  if (!can(actor, BILL.MANAGE)) throw new ApiError(403, 'Editing a bill needs the right to manage bills');
  if (bill.status !== 'draft') throw new ApiError(400, 'Only draft bills can be edited');
  let poCheck: { po: PoDoc; rev: number } | null = null;
  const before = { lines: bill.toObject().lines, subtotal: bill.subtotal, taxTotal: bill.taxTotal, total: bill.total, matchExceptions: bill.get('matchExceptions') };
  const newCurrency = typeof input.currency === 'string' && input.currency.trim() ? input.currency.trim().toUpperCase() : bill.currency;
  if (Array.isArray(input.lines)) {
    const po = bill.purchaseOrderId ? await PurchaseOrder.findOne({ _id: bill.purchaseOrderId, taskflowOrganizationId: toOrgOid(orgId) }) : null;
    let lines = normalizeBillLines(input.lines, po ? poTaxRate(po) : 0, newCurrency);
    if (po) {
      // Changed lines on a bill from a PO are checked against it again (AUT-198).
      const m = await matchAgainstPo(toOrgOid(orgId), po, lines, bill._id);
      lines = m.lines;
      bill.set('matchExceptions', m.exceptions.length ? m.exceptions : undefined);
      poCheck = { po, rev: m.rev };
    }
    bill.set('lines', lines);
    Object.assign(bill, billTotals(lines, newCurrency));
  }
  if (typeof input.currency === 'string' && bill.purchaseOrderId && input.currency.trim().toUpperCase() !== String(bill.currency).toUpperCase()) {
    throw new ApiError(400, 'A bill made from a purchase order stays in the PO currency');
  }
  for (const k of ['vendorBillRef', 'notes', 'currency'] as const) if (typeof input[k] === 'string') bill.set(k, input[k]);
  for (const k of ['billDate', 'dueDate'] as const) if (input[k]) bill.set(k, new Date(String(input[k])));
  await bill.save();
  if (poCheck && !(await bumpPoBillingRev(poCheck.po._id, poCheck.rev))) {
    await VendorBill.updateOne({ _id: bill._id }, { $set: { lines: before.lines, subtotal: before.subtotal, taxTotal: before.taxTotal, total: before.total, matchExceptions: before.matchExceptions } });
    throw new ApiError(409, `Another bill on ${poCheck.po.poNumber} was saved at the same moment. Check the PO and save this bill again`);
  }
  return bill.toObject();
}

async function approveBill(orgId: string, bill: InstanceType<typeof VendorBill>, userId: string) {
  bill.status = 'approved';
  bill.approvedBy = oid(userId);
  bill.approvedAt = new Date();
  await bill.save();
  logAudit({ userId, action: 'accounts.bill.approve', resourceType: 'vendor_bill', resourceId: String(bill._id), meta: { number: bill.number, total: bill.total } });
  autoPost(() => postBill(orgId, String(bill._id)), `bill ${bill.number}`);
}

/** The bill approval chain finished (called by the approval engine). A rejected bill goes back to draft. */
export async function applyBillChainOutcome(orgId: string, id: string, outcome: 'approved' | 'rejected', userId: string) {
  const bill = await VendorBill.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId), status: 'pending_approval' });
  if (!bill) return;
  if (outcome === 'approved') return approveBill(orgId, bill, userId);
  bill.status = 'draft';
  bill.set('submittedBy', undefined);
  bill.set('submittedAt', undefined);
  await bill.save();
  logAudit({ userId, action: 'accounts.bill.reject', resourceType: 'vendor_bill', resourceId: id, meta: { number: bill.number } });
}

export type BillPaymentInput = { amount?: unknown; date?: unknown; method?: unknown; bankAccountId?: unknown; reference?: unknown; fees?: unknown };

/**
 * Record a payment on an approved bill (AUT-166): the amount (what is still owed unless given), the day it was paid,
 * the method, the bank account it left from (one of the bank accounts in Banking, in the bill's currency), the bank's
 * reference and any fees the bank charged. It is posted on its own day: DR payable, DR fees / CR that bank. More than
 * is still owed is refused, and two payments at the same moment can't both take the last of it.
 *
 * `posting`: post now, to this ledger account and day, under this reference (a matched bank line, AUT-117).
 */
export async function payBill(
  ws: Ws,
  id: string,
  input: BillPaymentInput,
  posting?: PaidVia & { ref: string },
  extra: { userId?: string; paymentRunId?: unknown; awaitPosting?: boolean } = {}
) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Bill not found');
  const bill = await VendorBill.findOne({ _id: id, taskflowOrganizationId: orgOid }).lean();
  if (!bill) throw new ApiError(404, 'Bill not found');
  if (bill.status !== 'approved') throw new ApiError(400, bill.status === 'paid' ? `${bill.number} is already paid` : 'Approve the bill before paying it');
  const open = round2(bill.total - bill.amountPaid - (bill.amountCredited ?? 0), bill.currency);
  const amount = input.amount === undefined || input.amount === null || input.amount === '' ? open : round2(Number(input.amount), bill.currency);
  if (!(amount > 0)) throw new ApiError(400, 'Nothing to pay');
  if (amount > open + 0.005) throw new ApiError(400, `Only ${open} is still owed on ${bill.number}`);
  const fees = round2(Number(input.fees) || 0, bill.currency);
  if (fees < 0) throw new ApiError(400, 'Fees can not be negative');
  const method = input.method ? String(input.method) : 'bank_transfer';
  if (!(BILL_PAYMENT_METHODS as readonly string[]).includes(method)) throw new ApiError(400, `Unknown payment method ${method}`);
  let date = posting?.date ?? parseDay(input.date, 'start') ?? new Date();
  if (Number.isNaN(date.getTime())) throw new ApiError(400, 'Invalid payment date');
  if (date.getTime() > Date.now() + 366 * 86_400_000) throw new ApiError(400, 'The payment date is more than a year away');
  let via: PaidVia = posting ?? {};
  let bankAccountId: mongoose.Types.ObjectId | undefined;
  if (!posting) {
    if (input.bankAccountId) {
      const bank = mongoose.isValidObjectId(String(input.bankAccountId)) ? await BankAccount.findOne({ _id: input.bankAccountId, taskflowOrganizationId: orgOid }).lean() : null;
      if (!bank) throw new ApiError(400, 'Unknown bank account');
      if (bank.active === false) throw new ApiError(400, `${bank.name} is not active`);
      if (bank.currency !== bill.currency) throw new ApiError(400, `${bill.number} is in ${bill.currency}, ${bank.name} in ${bank.currency}`);
      bankAccountId = bank._id;
      via = { bank: bank.ledgerAccountId, date };
    } else via = { date };
  } else date = posting.date ?? date;
  if (fees > 0) {
    const s = await getAccountsSettings(orgId);
    if (s.autoPost && !s.accountMap.paymentFees && !s.accountMap.expenseDefault) throw new ApiError(400, 'Choose an account for bank and payment fees in Books settings first');
  }
  const ref = posting?.ref ?? `${id}:${crypto.randomBytes(4).toString('hex')}`;
  const updated = await VendorBill.findOneAndUpdate(
    {
      _id: bill._id,
      status: 'approved',
      $expr: { $lte: [{ $add: ['$amountPaid', { $ifNull: ['$amountCredited', 0] }, amount] }, { $add: ['$total', 0.005] }] },
    },
    {
      $inc: { amountPaid: amount },
      $push: {
        payments: {
          ref,
          amount,
          date,
          method,
          ...(bankAccountId ? { bankAccountId } : {}),
          ...(input.reference ? { reference: String(input.reference).trim().slice(0, 120) } : {}),
          fees,
          ...(extra.paymentRunId ? { paymentRunId: extra.paymentRunId } : {}),
          ...(extra.userId && mongoose.isValidObjectId(extra.userId) ? { createdBy: oid(extra.userId) } : {}),
          createdAt: new Date(),
        },
      },
    },
    { new: true }
  );
  if (!updated) throw new ApiError(409, `${bill.number} was paid or changed at the same moment. Check it and record the payment again`);
  if (round2(updated.amountPaid + (updated.amountCredited ?? 0), updated.currency) >= updated.total - 0.01) {
    updated.status = 'paid';
    await updated.save();
  }
  logAudit({ userId: extra.userId, action: 'accounts.bill.pay', resourceType: 'vendor_bill', resourceId: id, meta: { number: bill.number, amount, fees, method, date: date.toISOString().slice(0, 10), ref } });
  if (posting || extra.awaitPosting) await postBillPayment(orgId, id, amount, ref, via, fees);
  else autoPost(() => postBillPayment(orgId, id, amount, ref, via, fees), `bill payment ${bill.number}`);
  return updated.toObject();
}

// ── Credit notes ─────────────────────────────────────────────────────────

export async function listCreditNotes(ws: Ws, invoiceId?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  return CreditNote.find({ taskflowOrganizationId: orgOid, ...(invoiceId ? { invoiceId } : {}) }).populate('invoiceId', 'number').sort({ date: -1 }).lean();
}

export async function createCreditNote(ws: Ws, input: { invoiceId?: string; amount?: number; reason?: string; date?: string }, userId: string) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const inv = await BillingInvoice.findOne({ _id: input.invoiceId, taskflowOrganizationId: orgOid });
  if (!inv) throw new ApiError(404, 'Invoice not found');
  if (inv.status === 'draft' || inv.status === 'void') throw new ApiError(400, 'Credit notes apply to sent invoices only');
  const credited = round2((inv as unknown as { amountCredited?: number }).amountCredited ?? 0, inv.currency);
  const maxCredit = round2(inv.total - credited, inv.currency);
  const amount = round2(Number(input.amount), inv.currency);
  if (!(amount > 0) || amount > maxCredit) throw new ApiError(400, `Amount must be between 0 and ${maxCredit}`);
  // Tax share in proportion to the invoice's tax ratio.
  const taxAmount = inv.total ? round2((amount * (inv.taxTotal ?? 0)) / inv.total, inv.currency) : 0;
  const s = await getAccountsSettings(orgId);
  const number = await nextWorkspaceNumber(orgOid, { model: CreditNote, field: 'number', kind: 'credit_note', prefix: s.creditNotePrefix, padding: 5, label: 'credit note' });
  const cn = await CreditNote.create({
    taskflowOrganizationId: orgOid,
    number,
    invoiceId: inv._id,
    date: input.date ? new Date(input.date) : new Date(),
    amount,
    taxAmount,
    currency: inv.currency,
    reason: input.reason ? String(input.reason).slice(0, 500) : undefined,
    createdBy: oid(userId),
  });
  inv.set('amountCredited', round2(credited + amount, inv.currency));
  if ((inv.amountPaid ?? 0) + credited + amount >= inv.total - 0.01) inv.status = 'paid';
  await inv.save();
  autoPost(() => postCreditNote(orgId, String(cn._id)), `credit note ${cn.number}`);
  emitWorkspaceEvent(orgId, 'invoice.payment_recorded', { invoiceId: String(inv._id), number: inv.number, creditNote: cn.number, amount });
  return cn.toObject();
}

// ── Banking ──────────────────────────────────────────────────────────────

export async function listBankAccounts(ws: Ws) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const accounts = await BankAccount.find({ taskflowOrganizationId: orgOid }).populate('ledgerAccountId', 'code name').lean();
  const unreconciled = await BankTransaction.aggregate<{ _id: mongoose.Types.ObjectId; n: number }>([
    { $match: { taskflowOrganizationId: orgOid, matchedEntryId: null } },
    { $group: { _id: '$bankAccountId', n: { $sum: 1 } } },
  ]);
  return accounts.map((a) => ({ ...a, unreconciled: unreconciled.find((u) => String(u._id) === String(a._id))?.n ?? 0 }));
}

export async function saveBankAccount(ws: Ws, input: Record<string, unknown>, id?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const data: Record<string, unknown> = {};
  if (typeof input.name === 'string') data.name = input.name.trim().slice(0, 80);
  if (typeof input.currency === 'string') data.currency = input.currency.toUpperCase().slice(0, 3);
  if (typeof input.accountNumberLast4 === 'string') data.accountNumberLast4 = input.accountNumberLast4.replace(/\D/g, '').slice(-4);
  if (typeof input.active === 'boolean') data.active = input.active;
  if (input.ledgerAccountId) {
    const la = await LedgerAccount.findOne({ _id: input.ledgerAccountId, taskflowOrganizationId: orgOid, type: 'asset' }).lean();
    if (!la) throw new ApiError(400, 'Link the bank to an asset account in the chart of accounts');
    data.ledgerAccountId = la._id;
  }
  if (id) {
    const doc = await BankAccount.findOneAndUpdate({ _id: id, taskflowOrganizationId: orgOid }, { $set: data }, { new: true }).lean();
    if (!doc) throw new ApiError(404, 'Bank account not found');
    return doc;
  }
  if (!data.name || !data.ledgerAccountId) throw new ApiError(400, 'name and ledgerAccountId are required');
  return (await BankAccount.create({ ...data, taskflowOrganizationId: orgOid })).toObject();
}

/** Parse a simple statement CSV: date, description, amount (or debit/credit columns). */
export function parseStatementCsv(csv: string, currency?: string | null): Array<{ date: Date; description: string; amount: number; reference?: string }> {
  const lines = csv.replace(/\r/g, '').split('\n').filter((l) => l.trim());
  if (lines.length < 2) return [];
  const split = (l: string) => {
    const out: string[] = [];
    let cur = '';
    let q = false;
    for (const ch of l) {
      if (ch === '"') q = !q;
      else if (ch === ',' && !q) {
        out.push(cur.trim());
        cur = '';
      } else cur += ch;
    }
    out.push(cur.trim());
    return out;
  };
  const header = split(lines[0]).map((h) => h.toLowerCase());
  const col = (...names: string[]) => header.findIndex((h) => names.some((n) => h.includes(n)));
  const iDate = col('date');
  const iDesc = col('description', 'narration', 'details', 'particular');
  const iAmt = col('amount');
  const iDebit = col('debit', 'withdrawal');
  const iCredit = col('credit', 'deposit');
  const iRef = col('reference', 'ref', 'cheque');
  if (iDate < 0 || iDesc < 0 || (iAmt < 0 && iDebit < 0 && iCredit < 0)) {
    throw new ApiError(400, 'CSV needs date, description and amount (or debit/credit) columns');
  }
  const num = (v?: string) => Number(String(v ?? '').replace(/[^0-9.-]/g, '')) || 0;
  return lines.slice(1).flatMap((l) => {
    const c = split(l);
    const date = new Date(c[iDate]);
    if (Number.isNaN(date.getTime())) return [];
    const amount = iAmt >= 0 ? num(c[iAmt]) : num(c[iCredit]) - num(c[iDebit]);
    if (!amount) return [];
    return [{ date, description: c[iDesc] || '—', amount: round2(amount, currency), reference: iRef >= 0 ? c[iRef] : undefined }];
  });
}

export async function importStatement(ws: Ws, bankAccountId: string, csv: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const bank = await BankAccount.findOne({ _id: bankAccountId, taskflowOrganizationId: orgOid }).lean();
  if (!bank) throw new ApiError(404, 'Bank account not found');
  const rows = parseStatementCsv(String(csv ?? '').slice(0, 2_000_000), bank.currency);
  let imported = 0;
  for (const r of rows) {
    const importHash = crypto.createHash('sha1').update(`${r.date.toISOString().slice(0, 10)}|${r.description}|${r.amount}|${r.reference ?? ''}`).digest('hex');
    try {
      await BankTransaction.create({ taskflowOrganizationId: orgOid, bankAccountId: bank._id, ...r, importHash });
      imported++;
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err;
    }
  }
  return { parsed: rows.length, imported, duplicates: rows.length - imported };
}

/** Unreconciled statement lines with likely journal matches (same amount on the bank account, ±7 days). */
export async function reconciliation(ws: Ws, bankAccountId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const bank = await BankAccount.findOne({ _id: bankAccountId, taskflowOrganizationId: orgOid }).lean();
  if (!bank) throw new ApiError(404, 'Bank account not found');
  const txns = await BankTransaction.find({ bankAccountId: bank._id, matchedEntryId: null }).sort({ date: 1 }).limit(300).lean();
  const matchedIds = await matchedEntryIdsIn(orgOid);
  const out = [];
  for (const t of txns) {
    const window = { $gte: new Date(t.date.getTime() - 7 * 86_400_000), $lte: new Date(t.date.getTime() + 7 * 86_400_000) };
    const side = t.amount > 0 ? 'debit' : 'credit';
    const candidates = await JournalEntry.find({
      taskflowOrganizationId: orgOid,
      status: 'posted',
      // A reversed entry and its reversal cancel out, so neither is a match for a bank line (AUT-158).
      reversedById: { $exists: false },
      sourceType: { $ne: 'reversal' },
      date: window,
      _id: { $nin: matchedIds },
      lines: { $elemMatch: { accountId: bank.ledgerAccountId, [side]: Math.abs(t.amount) } },
    })
      .select('number date memo')
      .limit(5)
      .lean();
    out.push({ ...t, candidates });
  }
  return out;
}

/**
 * What a set of entries puts through a bank's ledger account, money in positive (AUT-163). Pure, for tests.
 */
export function bankAmountOf(entries: Array<{ lines: Array<{ accountId: unknown; debit?: number; credit?: number }> }>, ledgerAccountId: unknown, currency?: string | null) {
  return round2(
    entries.reduce(
      (t, e) => t + e.lines.filter((l) => String(l.accountId) === String(ledgerAccountId)).reduce((x, l) => x + (Number(l.debit) || 0) - (Number(l.credit) || 0), 0),
      0
    ),
    currency
  );
}

/** Ids of entries already matched to a statement line other than `exceptTxnId`, anywhere in the workspace. */
export async function matchedEntryIdsIn(orgOid: mongoose.Types.ObjectId, exceptTxnId?: unknown) {
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid, matchedEntryId: { $ne: null } };
  if (exceptTxnId) filter._id = { $ne: exceptTxnId };
  const lines = await BankTransaction.find(filter).select('matchedEntryId matchedEntryIds').lean();
  return lines.flatMap((l) => (l.matchedEntryIds?.length ? l.matchedEntryIds : [l.matchedEntryId!]));
}

/**
 * Match a statement line to one or more posted entries, or unmatch it with none (AUT-163). A match is only taken when
 * every entry is posted and not reversed, touches this bank's ledger account in the same direction as the line, the
 * entries together put the line's exact signed amount through that account, and none is matched to another line.
 */
export async function matchTransaction(ws: Ws, txnId: string, entryIds: string | string[] | null, userId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  if (!mongoose.isValidObjectId(txnId)) throw new ApiError(404, 'Transaction not found');
  const txn = await BankTransaction.findOne({ _id: txnId, taskflowOrganizationId: orgOid });
  if (!txn) throw new ApiError(404, 'Transaction not found');
  const ids = [...new Set((Array.isArray(entryIds) ? entryIds : entryIds ? [entryIds] : []).map(String))];
  if (!ids.length) {
    txn.matchedEntryId = undefined;
    txn.set('matchedEntryIds', undefined);
    txn.reconciledAt = undefined;
    txn.reconciledBy = undefined;
    await txn.save();
    return txn.toObject();
  }
  if (ids.length > 20) throw new ApiError(400, 'Match a statement line to 20 entries at most');
  if (ids.some((id) => !mongoose.isValidObjectId(id))) throw new ApiError(404, 'Journal entry not found');
  if (txn.matchedEntryId) throw new ApiError(409, 'This statement line is already reconciled. Unmatch it first');
  const bank = await BankAccount.findOne({ _id: txn.bankAccountId, taskflowOrganizationId: orgOid }).lean();
  if (!bank) throw new ApiError(404, 'Bank account not found');
  const entries = await JournalEntry.find({ _id: { $in: ids }, taskflowOrganizationId: orgOid }).select('number status reversedById sourceType lines currency').lean();
  if (entries.length !== ids.length) throw new ApiError(404, 'Journal entry not found');
  for (const e of entries) {
    if (e.status !== 'posted' || e.reversedById || e.sourceType === 'reversal') throw new ApiError(400, `${e.number} is voided or reversed, so it can't clear a statement line`);
    const own = bankAmountOf([e], bank.ledgerAccountId, bank.currency);
    if (!e.lines.some((l) => String(l.accountId) === String(bank.ledgerAccountId)) || !own) {
      throw new ApiError(400, `${e.number} does not post to this bank's ledger account`);
    }
    if (Math.sign(own) !== Math.sign(txn.amount)) {
      throw new ApiError(400, `${e.number} is money ${own > 0 ? 'in' : 'out'} on this bank, but the statement line is money ${txn.amount > 0 ? 'in' : 'out'}`);
    }
  }
  const total = bankAmountOf(entries, bank.ledgerAccountId, bank.currency);
  if (Math.abs(total - round2(txn.amount, bank.currency)) > 0.0005) {
    throw new ApiError(400, `The ${entries.length > 1 ? 'entries add' : 'entry adds'} up to ${Math.abs(total)} on this bank, but the statement line is ${Math.abs(round2(txn.amount, bank.currency))}`);
  }
  const taken = new Set((await matchedEntryIdsIn(orgOid, txn._id)).map(String));
  const clash = entries.find((e) => taken.has(String(e._id)));
  if (clash) throw new ApiError(409, `${clash.number} is already matched to another statement line`);
  try {
    // Only while the line is still open, and the index keeps an entry on one line even when two people match at once.
    const done = await BankTransaction.findOneAndUpdate(
      { _id: txn._id, matchedEntryId: null },
      {
        $set: { matchedEntryId: entries[0]._id, matchedEntryIds: entries.map((e) => e._id), reconciledAt: new Date(), reconciledBy: oid(userId) },
        $unset: { unreconciledReason: 1, unreconciledAt: 1 },
      },
      { new: true }
    ).lean();
    if (!done) throw new ApiError(409, 'This statement line is already reconciled. Unmatch it first');
    return done;
  } catch (err) {
    if ((err as { code?: number }).code === 11000) throw new ApiError(409, 'One of these entries is already matched to another statement line');
    throw err;
  }
}

/** Bank line with no matching entry (fees, interest): book it against an account and match it. */
export async function bookTransaction(ws: Ws, txnId: string, counterAccountId: string, userId: string) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const txn = await BankTransaction.findOne({ _id: txnId, taskflowOrganizationId: orgOid });
  if (!txn) throw new ApiError(404, 'Transaction not found');
  if (txn.matchedEntryId) throw new ApiError(400, 'Already reconciled');
  const bank = await BankAccount.findById(txn.bankAccountId).lean();
  if (!bank) throw new ApiError(404, 'Bank account not found');
  const { createJournal } = await import('./ledger.service');
  const amt = Math.abs(txn.amount);
  const entry = await createJournal(
    orgId,
    {
      date: txn.date,
      memo: `Bank: ${txn.description}`,
      currency: bank.currency,
      lines:
        txn.amount > 0
          ? [
              { accountId: bank.ledgerAccountId, debit: amt },
              { accountId: counterAccountId, credit: amt },
            ]
          : [
              { accountId: counterAccountId, debit: amt },
              { accountId: bank.ledgerAccountId, credit: amt },
            ],
      sourceType: 'bank',
      sourceId: String(txn._id),
    },
    userId
  );
  if (!entry) throw new ApiError(409, 'Already booked');
  return matchTransaction(orgId, txnId, String(entry._id), userId);
}
