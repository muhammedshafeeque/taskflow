/**
 * AUT-317: each opening customer balance is an open "opening balance" invoice, and each opening vendor balance an
 * approved "opening balance" bill, so they show in ageing, statements, payment recording and reminders. They post
 * nothing to the books, because the opening entry already holds the receivable and the payable.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { BillingInvoice } from '../billing/models/billingInvoice.model';
import { VendorBill } from './ledger.models';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { dayString } from './ledgerPeriods';
import { roundMoney } from '../../shared/money';

export type OpeningParty = { crmAccountId: mongoose.Types.ObjectId; amount: number; reference?: string; dueDate?: Date };
type Kind = 'customer' | 'vendor';

const key = (accountId: unknown, reference?: string | null) => `${String(accountId)}|${(reference ?? '').trim().toLowerCase()}`;
const paidOn = (i: { amountPaid?: number; amountCredited?: number }) => (i.amountPaid ?? 0) + (i.amountCredited ?? 0);

async function existing(orgOid: mongoose.Types.ObjectId, kind: Kind) {
  if (kind === 'customer') {
    const rows = await BillingInvoice.find({ taskflowOrganizationId: orgOid, openingBalance: true, status: { $ne: 'void' } }).lean();
    return rows.map((r) => ({ id: r._id, number: r.number, accountId: r.accountId, reference: r.poNumber, total: r.total, paid: paidOn(r) }));
  }
  const rows = await VendorBill.find({ taskflowOrganizationId: orgOid, openingBalance: true, status: { $ne: 'void' } }).lean();
  return rows.map((r) => ({ id: r._id, number: r.number, accountId: r.vendorAccountId, reference: r.vendorBillRef, total: r.total, paid: paidOn(r) }));
}

/**
 * Refuses a change that would drop or change an opening item that has already been paid or credited, before anything
 * is saved. A paid item stays when the new list has the same account, reference and amount.
 */
export async function checkOpeningItems(orgOid: mongoose.Types.ObjectId, customers: OpeningParty[], vendors: OpeningParty[], currency: string) {
  for (const [kind, rows] of [['customer', customers], ['vendor', vendors]] as const) {
    const wanted = new Map(rows.map((r) => [key(r.crmAccountId, r.reference), roundMoney(r.amount, currency)]));
    for (const item of await existing(orgOid, kind)) {
      if (!(item.paid > 0)) continue;
      const amount = wanted.get(key(item.accountId, item.reference));
      if (amount !== roundMoney(item.total, currency)) {
        const name = (await CrmAccount.findById(item.accountId).select('name').lean())?.name ?? 'an account';
        throw new ApiError(
          409,
          `${item.number}, the opening ${kind === 'customer' ? 'receivable' : 'payable'} for ${name}, already has payments or credits, so it can't be changed or removed here. Keep it in the list with the same amount and reference, or undo its payments first`
        );
      }
    }
  }
}

/** Makes the open items match the lists: unpaid ones are replaced, paid ones are kept and get the new due date. */
export async function syncOpeningItems(orgOid: mongoose.Types.ObjectId, date: Date, customers: OpeningParty[], vendors: OpeningParty[], currency: string, userId?: string) {
  const by = userId && mongoose.Types.ObjectId.isValid(userId) ? new mongoose.Types.ObjectId(userId) : undefined;
  const day = dayString(date).replace(/-/g, '');
  for (const kind of ['customer', 'vendor'] as const) {
    const rows = kind === 'customer' ? customers : vendors;
    const Model = (kind === 'customer' ? BillingInvoice : VendorBill) as unknown as mongoose.Model<Record<string, unknown>>;
    const items = await existing(orgOid, kind);
    const kept = new Map(items.filter((i) => i.paid > 0).map((i) => [key(i.accountId, i.reference), i]));
    const unpaid = items.filter((i) => !(i.paid > 0)).map((i) => i.id);
    if (unpaid.length) await Model.deleteMany({ _id: { $in: unpaid }, taskflowOrganizationId: orgOid });
    const used = new Set((await Model.find({ taskflowOrganizationId: orgOid, number: new RegExp(`^OB-${day}-`) }).select('number').lean()).map((d) => String(d.number)));
    let n = 0;
    const nextNumber = () => {
      let num: string;
      do num = `OB-${day}-${String(++n).padStart(3, '0')}`;
      while (used.has(num));
      used.add(num);
      return num;
    };
    for (const r of rows) {
      const amount = roundMoney(r.amount, currency);
      const due = r.dueDate ?? date;
      const keep = kept.get(key(r.crmAccountId, r.reference));
      if (keep) {
        await Model.updateOne({ _id: keep.id }, { $set: { dueDate: due } });
        continue;
      }
      const description = r.reference ? `Opening balance (${r.reference})` : `Opening balance as of ${dayString(date)}`;
      if (kind === 'customer') {
        await BillingInvoice.create({
          taskflowOrganizationId: orgOid,
          accountId: r.crmAccountId,
          number: nextNumber(),
          status: 'sent',
          issueDate: date,
          dueDate: due,
          currency,
          subtotal: amount,
          taxTotal: 0,
          total: amount,
          amountPaid: 0,
          lines: [{ description, quantity: 1, unitPrice: amount, taxRate: 0, amount }],
          poNumber: r.reference || undefined,
          notes: 'Opening balance brought over from earlier books',
          postedToAccounts: true,
          openingBalance: true,
          createdBy: by,
        });
      } else {
        await VendorBill.create({
          taskflowOrganizationId: orgOid,
          vendorAccountId: r.crmAccountId,
          number: nextNumber(),
          vendorBillRef: r.reference || undefined,
          billDate: date,
          dueDate: due,
          currency,
          lines: [{ description, quantity: 1, unitPrice: amount, taxRate: 0, amount }],
          subtotal: amount,
          taxTotal: 0,
          total: amount,
          amountPaid: 0,
          status: 'approved',
          notes: 'Opening balance brought over from earlier books',
          openingBalance: true,
          approvedAt: new Date(),
          approvedBy: by,
          createdBy: by,
        });
      }
    }
    // Paid items that are no longer listed can't exist here: checkOpeningItems refused them first.
  }
}

/** Fields that may change on an opening item outside Opening balances: dates and notes, never the amounts. */
export function assertOpeningItemEdit(doc: { openingBalance?: boolean | null }, input: Record<string, unknown>, allowed: string[]) {
  if (!doc.openingBalance) return;
  const changed = Object.keys(input).filter((k) => input[k] !== undefined && !allowed.includes(k));
  if (changed.length) throw new ApiError(400, 'This is an opening balance. Change its amount, account or reference in Books, Opening balances. Here only the due date and notes can change');
}
