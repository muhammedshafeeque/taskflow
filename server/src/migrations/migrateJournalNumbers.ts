import mongoose from 'mongoose';
import { JournalEntry } from '../modules/ledger/ledger.models';
import { nextJournalNumber } from '../modules/ledger/ledger.service';

/**
 * AUT-160: journal numbers used to be "count + 1", so entries posted at the same moment could share a number. Keep the
 * oldest entry with each number, give every other one the next free number (remembering the old one in
 * `previousNumber`), then build the unique (workspace, number) index. Safe to run on every start.
 */
export async function migrateJournalNumbersIfNeeded(): Promise<{ renumbered: number }> {
  const dupes = await JournalEntry.aggregate<{ _id: { org: mongoose.Types.ObjectId; number: string }; ids: mongoose.Types.ObjectId[] }>([
    { $sort: { _id: 1 } },
    { $group: { _id: { org: '$taskflowOrganizationId', number: '$number' }, ids: { $push: '$_id' }, n: { $sum: 1 } } },
    { $match: { n: { $gt: 1 } } },
  ]).allowDiskUse(true);
  let renumbered = 0;
  for (const d of dupes) {
    for (const id of d.ids.slice(1)) {
      // The unique index may not exist yet, so check the number is free before taking it.
      for (let i = 0; i < 50; i++) {
        const number = await nextJournalNumber(d._id.org);
        if (await JournalEntry.exists({ taskflowOrganizationId: d._id.org, number })) continue;
        await JournalEntry.updateOne({ _id: id }, { $set: { number, previousNumber: d._id.number } });
        renumbered += 1;
        break;
      }
    }
  }
  if (renumbered > 0) console.log(`[migrate] journal numbers: renumbered ${renumbered} duplicate entr${renumbered === 1 ? 'y' : 'ies'}`);
  await JournalEntry.createIndexes();
  return { renumbered };
}
