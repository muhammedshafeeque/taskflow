/**
 * AUT-165: the general ledger of an account comes from posted journal entries: opening balance, each line with a
 * running balance and its source, closing balance, and the same balance as the trial balance. Voided entries are out.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { JournalEntry, LedgerAccount } from './ledger.models';
import * as ledger from './ledger.service';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const org = new mongoose.Types.ObjectId();
const ws = String(org);
let mongo: MongoMemoryServer;
const acct = async (code: string) => String((await LedgerAccount.findOne({ taskflowOrganizationId: org, code }).lean())!._id);

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  await JournalEntry.syncIndexes();
  await ledger.applyStarterChart(ws);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

const post = async (date: string, debit: string, credit: string, amount: number, extra: Partial<ledger.JournalInput> = {}) =>
  ledger.createJournal(ws, { date, memo: `Entry ${date}`, lines: [{ accountId: await acct(debit), debit: amount }, { accountId: await acct(credit), credit: amount }], ...extra });

it('shows opening, running and closing balances from the journal, matching the trial balance', async () => {
  await post('2026-03-15', '1100', '4000', 1000, { sourceType: 'invoice', sourceId: String(new mongoose.Types.ObjectId()) });
  await post('2026-04-05', '1100', '4000', 500);
  await post('2026-04-20', '1000', '1100', 300, { sourceType: 'payment', sourceId: 'pay1' });
  await post('2026-04-25', '1100', '4000', 9999, { sourceType: 'invoice', sourceId: 'gone' });
  await ledger.voidSourceEntries(ws, 'invoice', 'gone', 'Wrong', undefined);

  const gl = await ledger.generalLedger(ws, { accountId: await acct('1100'), from: '2026-04-01', to: '2026-04-30' });
  expect(gl.opening).toBe(1000);
  expect(gl.rows.map((r) => [r.debit, r.credit, r.balance])).toEqual([[500, 0, 1500], [0, 300, 1200]]);
  expect(gl.rows[1]).toMatchObject({ sourceType: 'payment', link: '/billing/invoices' });
  expect(gl.closing).toBe(1200);
  const tb = await ledger.trialBalance(ws, '2026-04-30');
  expect(tb.rows.find((r) => r.code === '1100')?.balance).toBe(1200);

  const csv = await ledger.generalLedgerCsv(ws, { accountId: await acct('1100'), from: '2026-04-01', to: '2026-04-30' });
  expect(csv.csv.split('\n')[1]).toContain('Opening balance');
  expect(csv.filename).toBe('ledger-1100-2026-04-01-to-2026-04-30.csv');
});
