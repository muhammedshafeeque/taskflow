/**
 * AUT-306: credit note numbers come from the workspace counter, so credit notes made at the same moment never share a
 * number; (workspace, number) is unique; and existing duplicates are renumbered, keeping the oldest.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Organization } from '../organizations/organization.model';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { CreditNote } from './ledger.models';
import * as payables from './payables.service';
import * as billing from '../billing/billing.service';
import { migrateCreditNoteNumbersIfNeeded } from '../../migrations/migrateCreditNoteNumbers';

jest.mock('../../services/email.service', () => new Proxy({}, { get: (_t, n) => (n === '__esModule' ? true : n === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let org = '';
let invoiceId = '';
const userId = String(new mongoose.Types.ObjectId());

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  await CreditNote.syncIndexes();
  org = String((await Organization.create({ name: 'Northwind', slug: 'aut306', createdBy: new mongoose.Types.ObjectId() }))._id);
  const accountId = String((await CrmAccount.create({ taskflowOrganizationId: org, name: 'Acme' }))._id);
  const draft = await billing.createInvoice(org, { accountId, lines: [{ description: 'Design work', quantity: 1, unitPrice: 10_000 }] }, userId);
  invoiceId = String(draft!._id);
  await billing.updateInvoice(invoiceId, org, { status: 'sent' }, userId);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

it('gives 10 credit notes made at once 10 different numbers', async () => {
  const made = await Promise.all(Array.from({ length: 10 }, () => payables.createCreditNote(org, { invoiceId, amount: 10, reason: 'Discount' }, userId)));
  const numbers = made.map((c) => (c as { number: string }).number);
  expect(new Set(numbers).size).toBe(10);
});

it('refuses a second credit note with the same number in a workspace', async () => {
  const one = await CreditNote.findOne({ taskflowOrganizationId: org }).lean();
  await expect(
    CreditNote.create({ taskflowOrganizationId: org, number: one!.number, invoiceId, date: new Date(), amount: 1, currency: one!.currency })
  ).rejects.toMatchObject({ code: 11000 });
});

it('renumbers existing duplicates, keeps the oldest, and builds the unique index', async () => {
  await CreditNote.collection.dropIndex('taskflowOrganizationId_1_number_1');
  const oid = new mongoose.Types.ObjectId(org);
  for (const number of ['CN-00050', 'CN-00050', 'CN-00050']) {
    await CreditNote.collection.insertOne({ taskflowOrganizationId: oid, number, invoiceId: new mongoose.Types.ObjectId(invoiceId), date: new Date(), amount: 1, currency: 'INR' });
  }
  const { renumbered } = await migrateCreditNoteNumbersIfNeeded();
  expect(renumbered).toBe(2);
  const all = await CreditNote.find({ taskflowOrganizationId: org }).lean();
  expect(new Set(all.map((c) => c.number)).size).toBe(all.length);
  expect(all.filter((c) => c.number === 'CN-00050')).toHaveLength(1);
  expect(all.filter((c) => c.previousNumber === 'CN-00050')).toHaveLength(2);
  const indexes = await CreditNote.collection.indexes();
  expect(indexes.some((i) => i.name === 'taskflowOrganizationId_1_number_1' && i.unique)).toBe(true);
  expect(await migrateCreditNoteNumbersIfNeeded()).toEqual({ renumbered: 0 });
});
