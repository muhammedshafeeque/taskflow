/**
 * AUT-313: vendor bill numbers come from the workspace counter, so bills entered at the same moment never share a
 * number; (workspace, number) is unique; and existing duplicates are renumbered, keeping the oldest.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Organization } from '../organizations/organization.model';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { VendorBill } from './ledger.models';
import * as payables from './payables.service';
import { migrateVendorBillNumbersIfNeeded } from '../../migrations/migrateVendorBillNumbers';

jest.mock('../../services/email.service', () => new Proxy({}, { get: (_t, n) => (n === '__esModule' ? true : n === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let org = '';
let vendor = '';
const userId = String(new mongoose.Types.ObjectId());

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  await VendorBill.syncIndexes();
  org = String((await Organization.create({ name: 'Northwind', slug: 'aut313', createdBy: new mongoose.Types.ObjectId() }))._id);
  vendor = String((await CrmAccount.create({ taskflowOrganizationId: org, name: 'Hosting Co', type: 'vendor' }))._id);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

it('gives 10 bills entered at once 10 different numbers', async () => {
  const made = await Promise.all(Array.from({ length: 10 }, () => payables.createBill(org, { vendorAccountId: vendor, lines: [{ description: 'Hosting', quantity: 1, unitPrice: 100 }] }, userId)));
  const numbers = made.map((b) => (b as { number: string }).number);
  expect(new Set(numbers).size).toBe(10);
  expect(numbers.every((n) => /^BILL-\d{5}$/.test(n))).toBe(true);
});

it('refuses a second bill with the same number in a workspace, but not in another workspace', async () => {
  const one = await VendorBill.findOne({ taskflowOrganizationId: org }).lean();
  const bill = { vendorAccountId: vendor, billDate: new Date(), total: 1, lines: [{ description: 'x', amount: 1 }] };
  await expect(VendorBill.create({ ...bill, taskflowOrganizationId: org, number: one!.number })).rejects.toMatchObject({ code: 11000 });
  await expect(VendorBill.create({ ...bill, taskflowOrganizationId: new mongoose.Types.ObjectId(), number: one!.number })).resolves.toBeTruthy();
});

it('renumbers existing duplicates, keeps the oldest, and builds the unique index', async () => {
  await VendorBill.collection.dropIndex('taskflowOrganizationId_1_number_1');
  const oid = new mongoose.Types.ObjectId(org);
  const first = new mongoose.Types.ObjectId();
  for (const _id of [first, new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()]) {
    await VendorBill.collection.insertOne({ _id, taskflowOrganizationId: oid, number: 'BILL-00050', vendorAccountId: new mongoose.Types.ObjectId(vendor), billDate: new Date(), total: 1, lines: [], status: 'draft' });
  }
  const { renumbered } = await migrateVendorBillNumbersIfNeeded();
  expect(renumbered).toBe(2);
  const all = await VendorBill.find({ taskflowOrganizationId: org }).lean();
  expect(new Set(all.map((b) => b.number)).size).toBe(all.length);
  expect(String(all.find((b) => b.number === 'BILL-00050')!._id)).toBe(String(first));
  expect(all.filter((b) => b.previousNumber === 'BILL-00050')).toHaveLength(2);
  const indexes = await VendorBill.collection.indexes();
  expect(indexes.some((i) => i.name === 'taskflowOrganizationId_1_number_1' && i.unique)).toBe(true);
  expect(await migrateVendorBillNumbersIfNeeded()).toEqual({ renumbered: 0 });
});
