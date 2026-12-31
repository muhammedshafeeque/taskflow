/**
 * Checking vendor bills against the purchase order they are for (AUT-198): only approved, ordered or received POs
 * can be billed, for the PO's vendor and currency, and what is billed per PO line and in total is compared with what
 * was ordered or received (a three-way match), within the tolerance set in procurement settings.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { PurchaseOrder, type IPurchaseOrder, type IPurchaseOrderLine } from './models/purchaseOrder.model';
import { ProcurementSettings } from './models/procurementSettings.model';
import { VendorBill } from '../ledger/ledger.models';

export const BILLABLE_PO_STATUSES = ['approved', 'ordered', 'partially_received', 'received'] as const;
export type BillMatchBasis = 'ordered' | 'received';
export type BillOverAction = 'block' | 'approval';

type Oid = mongoose.Types.ObjectId;
type PoLike = Pick<IPurchaseOrder, 'status' | 'lines' | 'total' | 'subtotal' | 'taxTotal' | 'poNumber' | 'currency'> & { _id: unknown; taxRate?: number | null; billingRev?: number };
export type MatchedBillLine = { description: string; quantity: number; unitPrice: number; taxRate: number; amount: number; purchaseOrderLine?: number };

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Accepted quantity of a line so far; a PO received before receipts existed counts as fully received (AUT-199). */
export function lineReceivedQty(po: { status: string }, line: Pick<IPurchaseOrderLine, 'receivedQty' | 'quantity'>): number {
  if (line.receivedQty != null) return line.receivedQty;
  return po.status === 'received' ? Number(line.quantity ?? 0) : 0;
}

/** The PO's tax % (stored since AUT-198; older POs work it out from their totals). */
export function poTaxRate(po: { taxRate?: number | null; subtotal?: number; taxTotal?: number }): number {
  if (po.taxRate != null) return po.taxRate;
  return po.subtotal ? Math.round(((po.taxTotal ?? 0) / po.subtotal) * 100 * 10000) / 10000 : 0;
}

export async function billMatchSettings(orgOid: Oid): Promise<{ basis: BillMatchBasis; tolerancePercent: number; overAction: BillOverAction }> {
  const s = await ProcurementSettings.findOne({ taskflowOrganizationId: orgOid }).select('billMatchBasis billTolerancePercent billOverAction').lean();
  return {
    basis: s?.billMatchBasis === 'received' ? 'received' : 'ordered',
    tolerancePercent: Number(s?.billTolerancePercent) || 0,
    overAction: s?.billOverAction === 'approval' ? 'approval' : 'block',
  };
}

/** What the other live (not void) bills on a PO already bill, per PO line and in total. */
export async function billedOnPo(orgOid: Oid, poId: unknown, excludeBillId?: unknown) {
  const bills = await VendorBill.find({
    taskflowOrganizationId: orgOid,
    purchaseOrderId: poId,
    status: { $ne: 'void' },
    ...(excludeBillId ? { _id: { $ne: excludeBillId } } : {}),
  })
    .select('lines total')
    .lean();
  const lines = new Map<number, { qty: number; amount: number }>();
  let total = 0;
  for (const b of bills) {
    total += Number(b.total ?? 0);
    for (const l of (b.lines ?? []) as Array<{ purchaseOrderLine?: number | null; quantity?: number; unitPrice?: number }>) {
      if (l.purchaseOrderLine == null) continue;
      const cur = lines.get(l.purchaseOrderLine) ?? { qty: 0, amount: 0 };
      cur.qty += Number(l.quantity ?? 0);
      cur.amount += Number(l.quantity ?? 0) * Number(l.unitPrice ?? 0);
      lines.set(l.purchaseOrderLine, cur);
    }
  }
  return { total: round2(total), lines, count: bills.length };
}

/** Tie each bill line to a PO line: by the index it carries, else by the same description. */
export function linkBillLines(po: PoLike, lines: MatchedBillLine[]): MatchedBillLine[] {
  const plain = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
  return lines.map((l) => {
    if (l.purchaseOrderLine != null) {
      if (!Number.isInteger(l.purchaseOrderLine) || l.purchaseOrderLine < 0 || l.purchaseOrderLine >= po.lines.length) {
        throw new ApiError(400, `Bill line "${l.description}" points at a line that ${po.poNumber} doesn't have`);
      }
      return l;
    }
    const i = po.lines.findIndex((pl) => plain(pl.description) === plain(l.description));
    return i >= 0 ? { ...l, purchaseOrderLine: i } : l;
  });
}

function basisQty(po: PoLike, line: IPurchaseOrderLine, basis: BillMatchBasis) {
  // A PO closed short (AUT-331) no longer orders what was cancelled.
  return basis === 'received' ? lineReceivedQty(po, line) : Number(line.quantity ?? 0) - Number(line.cancelledQty ?? 0);
}

/** The ways a bill goes past what its PO allows, in words. Empty when it matches. */
export function billMatchExceptions(
  po: PoLike,
  settings: { basis: BillMatchBasis; tolerancePercent: number },
  already: { total: number; lines: Map<number, { qty: number; amount: number }> },
  lines: MatchedBillLine[]
): string[] {
  const tol = 1 + settings.tolerancePercent / 100;
  const word = settings.basis === 'received' ? 'received' : 'ordered';
  const out: string[] = [];
  const byLine = new Map<number, { qty: number; amount: number }>();
  for (const l of lines) {
    if (l.purchaseOrderLine == null) continue;
    const cur = byLine.get(l.purchaseOrderLine) ?? { qty: 0, amount: 0 };
    cur.qty += l.quantity;
    cur.amount += l.quantity * l.unitPrice;
    byLine.set(l.purchaseOrderLine, cur);
  }
  for (const [i, b] of byLine) {
    const pl = po.lines[i];
    const prev = already.lines.get(i) ?? { qty: 0, amount: 0 };
    const allowed = basisQty(po, pl, settings.basis);
    const qty = Math.round((prev.qty + b.qty) * 10000) / 10000;
    if (qty > allowed * tol + 1e-9) out.push(`${pl.description}: ${qty} billed, ${allowed} ${word}`);
    const amount = round2(prev.amount + b.amount);
    const allowedAmount = round2(allowed * Number(pl.unitPrice ?? 0));
    if (amount > round2(allowedAmount * tol) + 0.005 && !(qty > allowed * tol + 1e-9)) {
      out.push(`${pl.description}: ${amount} billed before tax, ${allowedAmount} ${word} at the PO price`);
    }
  }
  const billTotal = round2(lines.reduce((s, l) => s + l.amount, 0));
  const cap =
    settings.basis === 'received'
      ? round2(po.lines.reduce((s, l) => s + lineReceivedQty(po, l) * Number(l.unitPrice ?? 0), 0) * (1 + poTaxRate(po) / 100))
      : round2(po.total);
  const sum = round2(already.total + billTotal);
  if (sum > round2(cap * tol) + 0.005) {
    out.push(`Bills on ${po.poNumber} would come to ${sum} ${po.currency}, more than the ${cap} ${word}${already.total ? ` (${already.total} already billed)` : ''}`);
  }
  return out;
}

/** Lines for a bill made from a PO without lines: what is still to bill on each PO line, with the PO's tax. */
export function remainingBillLines(po: PoLike, settings: { basis: BillMatchBasis }, already: { lines: Map<number, { qty: number }> }) {
  const tax = poTaxRate(po);
  return po.lines
    .map((l, i) => ({ l, i, qty: Math.round((basisQty(po, l, settings.basis) - (already.lines.get(i)?.qty ?? 0)) * 10000) / 10000 }))
    .filter((x) => x.qty > 0)
    .map((x) => ({ description: x.l.description, quantity: x.qty, unitPrice: Number(x.l.unitPrice ?? 0), taxRate: tax, purchaseOrderLine: x.i }));
}

export function assertBillablePo(po: PoLike) {
  if (!(BILLABLE_PO_STATUSES as readonly string[]).includes(po.status)) {
    throw new ApiError(400, `Bills can only be made from approved, ordered or received purchase orders. ${po.poNumber} is ${po.status.replace('_', ' ')}`);
  }
}

/**
 * Record that a bill on the PO was made or changed. Fails when another bill on the same PO got in between since `rev`
 * was read, so the caller undoes its change and asks to try again.
 */
export async function bumpPoBillingRev(poId: unknown, rev: number | undefined): Promise<boolean> {
  const r = await PurchaseOrder.updateOne({ _id: poId, billingRev: rev ? rev : { $in: [0, null] } }, { $inc: { billingRev: 1 } });
  return r.modifiedCount === 1;
}

/** Billed and still-to-bill amounts per PO (and per line) for the PO list. */
export async function poBillingSummaries(orgOid: Oid, pos: Array<PoLike & { _id: unknown }>) {
  if (!pos.length) return new Map<string, ReturnType<typeof summary>>();
  const bills = await VendorBill.find({ taskflowOrganizationId: orgOid, purchaseOrderId: { $in: pos.map((p) => p._id) }, status: { $ne: 'void' } })
    .select('purchaseOrderId lines total')
    .lean();
  const out = new Map<string, ReturnType<typeof summary>>();
  for (const po of pos) {
    const mine = bills.filter((b) => String(b.purchaseOrderId) === String(po._id));
    const lines = new Map<number, { qty: number; amount: number }>();
    for (const b of mine) {
      for (const l of (b.lines ?? []) as Array<{ purchaseOrderLine?: number | null; quantity?: number; unitPrice?: number }>) {
        if (l.purchaseOrderLine == null) continue;
        const cur = lines.get(l.purchaseOrderLine) ?? { qty: 0, amount: 0 };
        cur.qty += Number(l.quantity ?? 0);
        cur.amount += Number(l.quantity ?? 0) * Number(l.unitPrice ?? 0);
        lines.set(l.purchaseOrderLine, cur);
      }
    }
    out.set(String(po._id), summary(po, round2(mine.reduce((s, b) => s + Number(b.total ?? 0), 0)), lines, mine.length));
  }
  return out;
}

function summary(po: PoLike, billedTotal: number, lines: Map<number, { qty: number; amount: number }>, bills: number) {
  return {
    bills,
    billedTotal,
    remainingTotal: round2(Math.max(0, Number(po.total ?? 0) - billedTotal)),
    lines: po.lines.map((l, i) => ({
      billedQty: Math.round((lines.get(i)?.qty ?? 0) * 10000) / 10000,
      remainingQty: Math.max(0, Math.round((Number(l.quantity ?? 0) - (lines.get(i)?.qty ?? 0)) * 10000) / 10000),
    })),
  };
}
