/**
 * AUT-163: a statement line is only matched to entries that put its exact signed amount through the bank's ledger
 * account, an entry clears one line only, and a line whose entry is voided is opened again.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { BankAccount, BankTransaction, JournalEntry, LedgerAccount } from './ledger.models';
import * as ledger from './ledger.service';
import * as payables from './payables.service';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const org = new mongoose.Types.ObjectId();
const ws = String(org);
const userId = String(new mongoose.Types.ObjectId());
let mongo: MongoMemoryServer;
const acct = async (code: string) => String((await LedgerAccount.findOne({ taskflowOrganizationId: org, code }).lean())!._id);

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  await JournalEntry.syncIndexes();
  await BankTransaction.syncIndexes();
  await ledger.applyStarterChart(ws);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

const je = async (lines: Array<{ code: string; debit?: number; credit?: number }>, extra: Partial<ledger.JournalInput> = {}) =>
  (await ledger.createJournal(ws, { date: '2026-06-10', memo: 'Entry', lines: await Promise.all(lines.map(async (l) => ({ accountId: await acct(l.code), debit: l.debit, credit: l.credit }))), ...extra }, userId))!;

async function setup() {
  const bank = await BankAccount.create({ taskflowOrganizationId: org, name: 'Main', ledgerAccountId: await acct('1000'), currency: 'USD' });
  const line = async (amount: number, description = 'Line') =>
    BankTransaction.create({ taskflowOrganizationId: org, bankAccountId: bank._id, date: new Date('2026-06-10'), description, amount, importHash: `${description}${amount}${Math.random()}` });
  return { bank, line };
}

it('refuses an entry on another account, the wrong amount or the wrong direction', async () => {
  const { line } = await setup();
  const receipt = await line(5000);
  const salary = await je([{ code: '5000', debit: 50 }, { code: '2300', credit: 50 }]);
  await expect(payables.matchTransaction(ws, String(receipt._id), String(salary._id), userId)).rejects.toThrow(/does not post to this bank/);
  const small = await je([{ code: '1000', debit: 50 }, { code: '1100', credit: 50 }]);
  await expect(payables.matchTransaction(ws, String(receipt._id), String(small._id), userId)).rejects.toThrow(/adds up to 50/);
  const out = await je([{ code: '2000', debit: 5000 }, { code: '1000', credit: 5000 }]);
  await expect(payables.matchTransaction(ws, String(receipt._id), String(out._id), userId)).rejects.toThrow(/money out/);
  const right = await je([{ code: '1000', debit: 5000 }, { code: '1100', credit: 5000 }]);
  expect(await payables.matchTransaction(ws, String(receipt._id), String(right._id), userId)).toMatchObject({ matchedEntryId: right._id });
});

it('matches several entries that add up, and keeps an entry on one line only', async () => {
  const { line } = await setup();
  const deposit = await line(2000);
  const a = await je([{ code: '1000', debit: 1200 }, { code: '1100', credit: 1200 }]);
  const b = await je([{ code: '1000', debit: 800 }, { code: '1100', credit: 800 }]);
  const done = await payables.matchTransaction(ws, String(deposit._id), [String(a._id), String(b._id)], userId);
  expect(done.matchedEntryIds?.map(String)).toEqual([String(a._id), String(b._id)]);
  const other = await line(1200, 'Other');
  await expect(payables.matchTransaction(ws, String(other._id), String(a._id), userId)).rejects.toThrow(/already matched to another statement line/);
  // Neither is offered for the other line either.
  const recon = await payables.reconciliation(ws, String(other.bankAccountId));
  expect(recon[0].candidates).toHaveLength(0);
});

it('opens the line again when its entry is voided', async () => {
  const { line } = await setup();
  const receipt = await line(300);
  const inv = await je([{ code: '1000', debit: 300 }, { code: '1100', credit: 300 }], { sourceType: 'payment', sourceId: 'p1' });
  await payables.matchTransaction(ws, String(receipt._id), String(inv._id), userId);
  await ledger.voidSourceEntries(ws, 'payment', 'p1', 'Payment recorded twice', userId);
  const after = await BankTransaction.findById(receipt._id).lean();
  expect(after?.matchedEntryId).toBeUndefined();
  expect(after?.unreconciledReason).toMatch(/Payment recorded twice/);
});
