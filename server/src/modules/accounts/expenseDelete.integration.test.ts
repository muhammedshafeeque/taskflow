/**
 * AUT-162: only claims that were never posted can be deleted. Approved and paid claims are voided with a reason, which
 * takes their journal entries back out of the books, and both deleting and voiding are audited.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { AccountExpense } from './models/accountExpense.model';
import * as accounts from './accounts.service';
import * as ledger from '../ledger/ledger.service';
import { JournalEntry } from '../ledger/ledger.models';
import { AuditLog } from '../auditLogs/auditLog.model';
import { flushAuditLogs } from '../auditLogs/logAudit';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../guard/guard.realtime', () => ({ guardSoon: jest.fn() }));
jest.setTimeout(120_000);

const org = new mongoose.Types.ObjectId();
const ws = String(org);
const userId = String(new mongoose.Types.ObjectId());
let mongo: MongoMemoryServer;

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

const claim = (reference: string, status: string) =>
  AccountExpense.create({ taskflowOrganizationId: org, reference, description: 'Taxi', category: 'travel', status, amount: 250, currency: 'USD', expenseDate: new Date('2026-06-10'), submittedBy: userId, reimbursable: true });
const balance = async (code: string) => (await ledger.trialBalance(ws, '2026-12-31')).rows.find((r) => r.code === code)?.balance ?? 0;

it('deletes draft, submitted and rejected claims, and audits it', async () => {
  for (const s of ['draft', 'submitted', 'rejected']) {
    const x = await claim(`EXP-${s}`, s);
    await expect(accounts.deleteExpense(String(x._id), ws, userId)).resolves.toEqual({ deleted: true });
  }
  expect(await AccountExpense.countDocuments()).toBe(0);
  await flushAuditLogs();
  expect(await AuditLog.countDocuments({ action: 'accounts.expense.delete' })).toBe(3);
});

it('refuses to delete approved or paid claims and voids them instead, reversing their entries', async () => {
  const x = await claim('EXP-1', 'approved');
  await ledger.postExpense(ws, String(x._id));
  await AccountExpense.updateOne({ _id: x._id }, { $set: { status: 'paid' } });
  await ledger.postExpensePayment(ws, String(x._id));
  expect(await JournalEntry.countDocuments({ sourceId: String(x._id), status: 'posted' })).toBe(2);

  await expect(accounts.deleteExpense(String(x._id), ws, userId)).rejects.toThrow(/can't be deleted. Void it/);
  expect(await AccountExpense.exists({ _id: x._id })).toBeTruthy();

  await expect(accounts.voidExpense(String(x._id), ws, {}, userId)).rejects.toThrow(/why/);
  const voided = await accounts.voidExpense(String(x._id), ws, { reason: 'Claimed twice' }, userId);
  expect(voided).toMatchObject({ status: 'void', voidReason: 'Claimed twice' });
  expect(await JournalEntry.countDocuments({ sourceId: String(x._id), status: 'posted' })).toBe(0);
  // Nothing is left in the books for the claim.
  const tb = await ledger.trialBalance(ws, '2026-12-31');
  expect(tb.rows.every((r) => r.balance === 0)).toBe(true);
  expect(await balance('5100')).toBe(0);

  await expect(accounts.voidExpense(String(x._id), ws, { reason: 'Again' }, userId)).rejects.toThrow(/already void/);
  await expect(accounts.deleteExpense(String(x._id), ws, userId)).rejects.toThrow(/can't be deleted/);
  // A late automatic posting for a void claim posts nothing.
  expect(await ledger.postExpense(ws, String(x._id))).toBeNull();
  await flushAuditLogs();
  expect((await AuditLog.findOne({ action: 'accounts.expense.void' }).lean())?.meta).toMatchObject({ reference: 'EXP-1', from: 'paid', reason: 'Claimed twice' });
});

it('reverses on the first open day when the claim is in a closed period', async () => {
  const x = await claim('EXP-2', 'approved');
  await ledger.postExpense(ws, String(x._id));
  await ledger.setPeriodLock(ws, { closedThrough: '2026-06-30' }, userId);
  await accounts.voidExpense(String(x._id), ws, { reason: 'Not ours' }, userId);
  const reversal = await JournalEntry.findOne({ sourceType: 'reversal' }).lean();
  expect(reversal!.date.toISOString().slice(0, 10)).toBe('2026-07-01');
  // June keeps its figures.
  expect((await ledger.profitAndLoss(ws, '2026-06-01', '2026-06-30')).totalExpense).toBe(250);
});
