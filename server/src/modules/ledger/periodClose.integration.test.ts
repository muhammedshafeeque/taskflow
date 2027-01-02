/**
 * AUT-159: period lock and year-end close. Manual entries on closed days are refused, automatic ones move to the next
 * open day, reopening needs a reason and is audited, and the year-end close moves the year's profit into retained earnings.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { AccountsSettings, JournalEntry, LedgerAccount } from './ledger.models';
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

async function sale(date: string, amount: number) {
  return ledger.createJournal(ws, { date, memo: 'Sale', lines: [{ accountId: await acct('1000'), debit: amount }, { accountId: await acct('4000'), credit: amount }] }, userId);
}

it('refuses manual entries and moves automatic ones on closed days', async () => {
  await ledger.setPeriodLock(ws, { closedThrough: '2026-03-31' }, userId);
  expect((await ledger.getAccountsSettings(ws)).booksClosedThrough).toBe('2026-03-31');
  await expect(sale('2026-03-31', 100)).rejects.toThrow(/closed through 2026-03-31/);
  expect(await sale('2026-04-01', 100)).toBeTruthy();

  const auto = await ledger.createJournal(ws, { date: '2026-03-15', memo: 'Bill B-1', lines: [{ accountId: await acct('5100'), debit: 50 }, { accountId: await acct('2000'), credit: 50 }], sourceType: 'bill', sourceId: 'b1' });
  expect(auto!.date.toISOString()).toBe('2026-04-01T00:00:00.000Z');
  expect(auto!.requestedDate!.toISOString().slice(0, 10)).toBe('2026-03-15');
  expect(auto!.memo).toMatch(/dated 2026-03-15, in a closed period, so posted on 2026-04-01/);
});

it('needs a reason to reopen and audits every move', async () => {
  await ledger.setPeriodLock(ws, { closedThrough: '2026-03-31' }, userId);
  await expect(ledger.setPeriodLock(ws, { closedThrough: '2026-02-28' }, userId)).rejects.toThrow(/reason/);
  await expect(ledger.setPeriodLock(ws, { closedThrough: null }, userId)).rejects.toThrow(/reason/);
  await expect(ledger.setPeriodLock(ws, { closedThrough: '2999-01-01' }, userId)).rejects.toThrow(/today or an earlier day/);
  await ledger.setPeriodLock(ws, { closedThrough: '2026-02-28', reason: 'Late supplier bill' }, userId);
  expect((await AccountsSettings.findOne({ taskflowOrganizationId: org }).lean())!.booksClosedThrough!.toISOString().slice(0, 10)).toBe('2026-02-28');
  await flushAuditLogs();
  const logs = await AuditLog.find({ action: { $in: ['accounts.period.close', 'accounts.period.reopen'] } }).sort({ createdAt: 1 }).lean();
  expect(logs.map((l) => l.action)).toEqual(['accounts.period.close', 'accounts.period.reopen']);
  expect(logs[1].meta).toMatchObject({ from: '2026-03-31', to: '2026-02-28', reason: 'Late supplier bill' });
});

it('closes the year into retained earnings and the P&L still shows the year', async () => {
  await sale('2025-06-10', 1000);
  await ledger.createJournal(ws, { date: '2025-09-01', memo: 'Rent', lines: [{ accountId: await acct('5100'), debit: 300 }, { accountId: await acct('1000'), credit: 300 }] });
  await sale('2026-04-05', 200); // next year, untouched

  const closed = await ledger.yearEndClose(ws, { startYear: 2025 }, userId); // April start: FY2025-26
  expect(closed).toMatchObject({ year: 'FY2025-26', profit: 700, from: '2025-04-01', to: '2026-03-31' });
  const entry = await JournalEntry.findOne({ sourceType: 'year_end_close' }).lean();
  expect(entry!.date.toISOString().slice(0, 10)).toBe('2026-03-31');

  const pl = await ledger.profitAndLoss(ws, '2025-04-01', '2026-03-31');
  expect(pl.netProfit).toBe(700);
  const bs = await ledger.balanceSheet(ws, '2026-03-31');
  expect(bs.equity.find((r) => r.code === '3100')?.balance).toBe(700);
  expect(bs.retainedEarnings).toBe(0);
  expect(bs.balanced).toBe(true);

  // Running it again replaces the closing entry; once the year is locked it is refused.
  await ledger.createJournal(ws, { date: '2026-03-20', memo: 'Late fee', lines: [{ accountId: await acct('5100'), debit: 50 }, { accountId: await acct('1000'), credit: 50 }] });
  expect((await ledger.yearEndClose(ws, { startYear: 2025 }, userId)).profit).toBe(650);
  expect(await JournalEntry.countDocuments({ sourceType: 'year_end_close', status: 'posted' })).toBe(1);
  await ledger.setPeriodLock(ws, { closedThrough: '2026-03-31' }, userId);
  await expect(ledger.yearEndClose(ws, { startYear: 2025 }, userId)).rejects.toThrow(/already closed/);
  // The financial year running today can't be closed yet (AUT-420: from today's date, not a fixed year).
  const today = new Date();
  const runningFy = today.getUTCMonth() >= 3 ? today.getUTCFullYear() : today.getUTCFullYear() - 1;
  await expect(ledger.yearEndClose(ws, { startYear: runningFy }, userId)).rejects.toThrow(/hasn't ended/);
});

it('reports include everything dated on the last day and offer financial-year presets', async () => {
  await sale('2026-03-31T18:30:00Z', 100);
  expect((await ledger.profitAndLoss(ws, '2026-03-01', '2026-03-31')).totalIncome).toBe(100);
  const { presets } = await ledger.reportPeriods(ws);
  expect(presets.map((p) => p.key)).toEqual(['fy', 'fytd', 'last_fy', 'quarter', 'last_quarter', 'month', 'last_month']);
});
