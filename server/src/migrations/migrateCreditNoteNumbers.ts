import mongoose from 'mongoose';
import { CreditNote } from '../modules/ledger/ledger.models';
import { getAccountsSettings } from '../modules/ledger/ledger.service';
import { nextWorkspaceNumber } from '../modules/billing/workspaceNumber';

/**
 * AUT-306: credit note numbers used to be "count + 1", so two made at the same moment, or one made after a delete,
 * could repeat a number. Keep the oldest credit note with each number, give every other one the next free number from
 * the workspace counter (remembering the old one in `previousNumber`), then build the unique (workspace, number)
 * index. Safe to run on every start.
 */
export async function migrateCreditNoteNumbersIfNeeded(): Promise<{ renumbered: number }> {
  const dupes = await CreditNote.aggregate<{ _id: { org: mongoose.Types.ObjectId; number: string }; ids: mongoose.Types.ObjectId[] }>([
    { $sort: { _id: 1 } },
    { $group: { _id: { org: '$taskflowOrganizationId', number: '$number' }, ids: { $push: '$_id' }, n: { $sum: 1 } } },
    { $match: { n: { $gt: 1 } } },
  ]).allowDiskUse(true);
  let renumbered = 0;
  const prefixes = new Map<string, string>();
  for (const d of dupes) {
    const org = String(d._id.org);
    if (!prefixes.has(org)) prefixes.set(org, (await getAccountsSettings(org)).creditNotePrefix);
    for (const id of d.ids.slice(1)) {
      // nextWorkspaceNumber checks the number is free, so it works before the unique index exists.
      const number = await nextWorkspaceNumber(d._id.org, { model: CreditNote, field: 'number', kind: 'credit_note', prefix: prefixes.get(org)!, padding: 5, label: 'credit note' });
      await CreditNote.updateOne({ _id: id }, { $set: { number, previousNumber: d._id.number } });
      renumbered += 1;
    }
  }
  if (renumbered > 0) console.log(`[migrate] credit note numbers: renumbered ${renumbered} duplicate credit note${renumbered === 1 ? '' : 's'}`);
  await CreditNote.createIndexes();
  return { renumbered };
}
