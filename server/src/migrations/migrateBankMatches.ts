import { BankAccount, BankTransaction, JournalEntry } from '../modules/ledger/ledger.models';
import { bankAmountOf } from '../modules/ledger/payables.service';

/**
 * AUT-163: statement lines used to be matched to any posted entry. For every line reconciled before the check, keep the
 * match only when the entry posts the line's exact signed amount to that bank's ledger account and no older line already
 * holds the same entry. Other lines are opened again with the reason. Then build the one-line-per-entry index. Safe to
 * run on every start: only lines with no `matchedEntryIds` yet are looked at.
 */
export async function migrateBankMatchesIfNeeded(): Promise<{ kept: number; reopened: number }> {
  const lines = await BankTransaction.find({ matchedEntryId: { $ne: null }, matchedEntryIds: { $exists: false } }).sort({ reconciledAt: 1, _id: 1 }).lean();
  let kept = 0;
  let reopened = 0;
  if (lines.length) {
    const held = new Set(
      (await BankTransaction.find({ 'matchedEntryIds.0': { $exists: true } }).select('matchedEntryIds').lean()).flatMap((l) => (l.matchedEntryIds ?? []).map(String))
    );
    const banks = new Map((await BankAccount.find({ _id: { $in: [...new Set(lines.map((l) => String(l.bankAccountId)))] } }).select('ledgerAccountId').lean()).map((b) => [String(b._id), b]));
    for (const line of lines) {
      const entry = await JournalEntry.findById(line.matchedEntryId).select('number status reversedById lines').lean();
      const bank = banks.get(String(line.bankAccountId));
      let why: string | null = null;
      if (!entry || entry.status !== 'posted' || entry.reversedById) why = 'its entry is voided or missing';
      else if (!bank || Math.abs(bankAmountOf([entry], bank.ledgerAccountId) - Math.round(line.amount * 100) / 100) > 0.005) why = `${entry.number} does not put this amount through the bank's ledger account`;
      else if (held.has(String(entry._id))) why = `${entry.number} is already matched to another statement line`;
      if (why) {
        await BankTransaction.updateOne(
          { _id: line._id },
          { $unset: { matchedEntryId: 1, reconciledAt: 1, reconciledBy: 1 }, $set: { unreconciledReason: `Matched before the check, but ${why}`, unreconciledAt: new Date() } }
        );
        reopened += 1;
      } else {
        await BankTransaction.updateOne({ _id: line._id }, { $set: { matchedEntryIds: [entry!._id] } });
        held.add(String(entry!._id));
        kept += 1;
      }
    }
    console.log(`[migrate] bank matches: kept ${kept}, opened again ${reopened}`);
  }
  await BankTransaction.createIndexes();
  return { kept, reopened };
}
