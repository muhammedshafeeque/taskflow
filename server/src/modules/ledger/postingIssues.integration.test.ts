/**
 * AUT-164: a posting skipped for a missing account is listed with the reason, "Post all" posts it once the account is
 * mapped, and posting again never posts twice.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { AccountsSettings, JournalEntry, PostingIssue, VendorBill } from './ledger.models';
import * as ledger from './ledger.service';
import * as issues from './postingIssues.service';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const org = new mongoose.Types.ObjectId();
const ws = String(org);
let mongo: MongoMemoryServer;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  await JournalEntry.syncIndexes();
  await PostingIssue.syncIndexes();
  await ledger.applyStarterChart(ws);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

it('lists a skipped bill with why, and posts it once the account is mapped', async () => {
  const payable = (await ledger.getAccountsSettings(ws)).accountMap.payable;
  await AccountsSettings.updateOne({ taskflowOrganizationId: org }, { $unset: { 'accountMap.payable': 1 } });
  const bill = await VendorBill.create({ taskflowOrganizationId: org, number: 'BILL-1', vendorAccountId: new mongoose.Types.ObjectId(), billDate: new Date('2026-06-01'), total: 100, lines: [{ description: 'Hosting', amount: 100 }], status: 'approved' });
  expect(await ledger.postBill(ws, String(bill._id))).toBeNull();

  const open = await issues.listUnposted(ws);
  expect(open.total).toBe(1);
  expect(open.rows[0]).toMatchObject({ label: 'Bill BILL-1', kind: 'skipped', reason: 'Map the payable account in Accounts settings' });
  expect((await issues.postNow(ws, String(open.rows[0]._id))).posted).toBe(false);

  await ledger.updateAccountsSettings(ws, { accountMap: { payable: String(payable) } });
  expect(await issues.postAll(ws)).toMatchObject({ tried: 1, posted: 1 });
  expect((await issues.listUnposted(ws)).total).toBe(0);
  await ledger.postBill(ws, String(bill._id));
  expect(await JournalEntry.countDocuments({ sourceType: 'bill', sourceId: String(bill._id) })).toBe(1);
});

it('posts with "Post now" even while automatic posting is off', async () => {
  await ledger.updateAccountsSettings(ws, { autoPost: false });
  const bill = await VendorBill.create({ taskflowOrganizationId: org, number: 'BILL-2', vendorAccountId: new mongoose.Types.ObjectId(), billDate: new Date('2026-06-01'), total: 50, lines: [{ description: 'Paper', amount: 50 }], status: 'approved' });
  await ledger.postBill(ws, String(bill._id));
  const row = (await issues.listUnposted(ws)).rows[0];
  expect(row.reason).toMatch(/Automatic posting is off/);
  expect((await issues.postNow(ws, String(row._id))).posted).toBe(true);
});
