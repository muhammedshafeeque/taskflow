/**
 * AUT-158: voiding a journal entry. Manual entries need a reason and get a reversing entry (the original stays as it
 * was), automatic entries are voided from their document, a second void is refused, and every void is audited.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { JournalEntry, LedgerAccount } from './ledger.models';
import * as ledger from './ledger.service';
import { AuditLog } from '../auditLogs/auditLog.model';
import { flushAuditLogs } from '../auditLogs/logAudit';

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
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  await JournalEntry.syncIndexes();
  await ledger.applyStarterChart(ws);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

const entry = async (date: string, extra: Partial<ledger.JournalInput> = {}) =>
  (await ledger.createJournal(ws, { date, memo: 'Accrual', lines: [{ accountId: await acct('5100'), debit: 100 }, { accountId: await acct('2000'), credit: 100 }], ...extra }, userId))!;

it('reverses a manual entry with a reason and keeps the earlier period as it was', async () => {
  const je = await entry('2026-02-10');
  await expect(ledger.voidJournal(ws, String(je._id), {}, userId)).rejects.toThrow(/reason/);
  await ledger.setPeriodLock(ws, { closedThrough: '2026-03-31' }, userId);

  const voided = await ledger.voidJournal(ws, String(je._id), { reason: 'Booked twice', date: '2026-03-15' }, userId);
  expect(voided).toMatchObject({ status: 'posted', voidReason: 'Booked twice' });
  const reversal = await JournalEntry.findOne({ sourceType: 'reversal', sourceId: String(je._id) }).lean();
  expect(reversal!.date.toISOString().slice(0, 10)).toBe('2026-04-01'); // the asked-for day is closed
  expect(String(reversal!.reversesEntryId)).toBe(String(je._id));

  // February still shows the expense; from April it is gone.
  expect((await ledger.profitAndLoss(ws, '2026-02-01', '2026-02-28')).totalExpense).toBe(100);
  // The trial balance shows the expense and its reversal, so the account nets to nothing.
  expect((await ledger.trialBalance(ws, '2026-04-30')).rows.find((r) => r.code === '5100')?.balance ?? 0).toBe(0);

  await expect(ledger.voidJournal(ws, String(je._id), { reason: 'Again' }, userId)).rejects.toThrow(/already been voided/);
  await expect(ledger.voidJournal(ws, String(reversal!._id), { reason: 'Undo' }, userId)).rejects.toThrow(/reverses another entry/);
  await flushAuditLogs();
  const log = await AuditLog.findOne({ action: 'accounts.journal.void' }).lean();
  expect(log?.meta).toMatchObject({ number: je.number, reason: 'Booked twice', reversal: reversal!.number });
});

it('refuses automatic entries, which are voided from their document', async () => {
  const je = await entry('2026-05-01', { sourceType: 'invoice', sourceId: 'inv1' });
  await expect(ledger.voidJournal(ws, String(je._id), { reason: 'Wrong' }, userId)).rejects.toThrow(/posted automatically from its invoice/);

  // From the document: in place while the day is open...
  expect(await ledger.voidSourceEntries(ws, 'invoice', 'inv1', 'Invoice voided: wrong client', userId)).toBe(1);
  expect(await JournalEntry.findById(je._id).lean()).toMatchObject({ status: 'void', voidReason: 'Invoice voided: wrong client' });

  // ...and by a reversing entry once that day is closed.
  const bill = await entry('2026-05-02', { sourceType: 'bill', sourceId: 'b1' });
  await ledger.setPeriodLock(ws, { closedThrough: '2026-05-31' }, userId);
  await ledger.voidSourceEntries(ws, 'bill', 'b1', 'Bill voided', userId);
  expect(await JournalEntry.findById(bill._id).lean()).toMatchObject({ status: 'posted' });
  expect((await JournalEntry.findOne({ sourceType: 'reversal', sourceId: String(bill._id) }).lean())!.date.toISOString().slice(0, 10)).toBe('2026-06-01');
});
