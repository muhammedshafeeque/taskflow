import mongoose from 'mongoose';
import { VendorBill } from '../modules/ledger/ledger.models';
import { getAccountsSettings } from '../modules/ledger/ledger.service';
import { nextWorkspaceNumber } from '../modules/billing/workspaceNumber';

/**
 * AUT-313: vendor bill numbers used to be "count + 1", so two bills entered at the same moment could share a number.
 * New numbers come from the workspace counter since AUT-196. Keep the oldest bill with each number, give every other
 * one the next free number under the bill prefix (remembering the old one in `previousNumber`), then build the unique
 * (workspace, number) index. Safe to run on every start.
 */
export async function migrateVendorBillNumbersIfNeeded(): Promise<{ renumbered: number }> {
  const dupes = await VendorBill.aggregate<{ _id: { org: mongoose.Types.ObjectId; number: string }; ids: mongoose.Types.ObjectId[] }>([
    { $sort: { _id: 1 } },
    { $group: { _id: { org: '$taskflowOrganizationId', number: '$number' }, ids: { $push: '$_id' }, n: { $sum: 1 } } },
    { $match: { n: { $gt: 1 } } },
  ]).allowDiskUse(true);
  let renumbered = 0;
  const prefixes = new Map<string, string>();
  for (const d of dupes) {
    const org = String(d._id.org);
    if (!prefixes.has(org)) prefixes.set(org, (await getAccountsSettings(org)).billNumberPrefix);
    for (const id of d.ids.slice(1)) {
      // nextWorkspaceNumber checks the number is free, so it works before the unique index exists.
      const number = await nextWorkspaceNumber(d._id.org, { model: VendorBill, field: 'number', kind: 'vendor_bill', prefix: prefixes.get(org)!, padding: 5, label: 'bill' });
      await VendorBill.updateOne({ _id: id }, { $set: { number, previousNumber: d._id.number } });
      renumbered += 1;
    }
  }
  if (renumbered > 0) console.log(`[migrate] vendor bill numbers: renumbered ${renumbered} duplicate bill${renumbered === 1 ? '' : 's'}`);
  await VendorBill.createIndexes();
  return { renumbered };
}
