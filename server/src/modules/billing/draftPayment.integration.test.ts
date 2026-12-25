/**
 * AUT-146: a payment can't be recorded on a draft. A draft is sent first, which goes through the invoice approval
 * chain when it is on, so a payment can't be used to skip approval.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Organization } from '../organizations/organization.model';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { ApprovalPolicy } from '../approvals/approval.models';
import { JournalEntry } from '../ledger/ledger.models';
import { BillingInvoice } from './models/billingInvoice.model';
import * as billing from './billing.service';

jest.mock('../../services/email.service', () => new Proxy({}, { get: (_t, n) => (n === '__esModule' ? true : n === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let org = '';
let accountId = '';
const userId = String(new mongoose.Types.ObjectId());
const approver = String(new mongoose.Types.ObjectId());

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  org = String((await Organization.create({ name: 'Northwind', slug: 'aut146', createdBy: new mongoose.Types.ObjectId() }))._id);
  accountId = String((await CrmAccount.create({ taskflowOrganizationId: org, name: 'Acme' }))._id);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

it('refuses a payment on a draft, with or without the approval chain', async () => {
  const plain = await billing.createInvoice(org, { accountId, lines: [{ description: 'Work', unitPrice: 500 }] }, userId);
  await expect(billing.recordPayment(String(plain!._id), org, { markPaid: true }, undefined, userId)).rejects.toThrow(/Send the invoice first/);

  await ApprovalPolicy.create({ taskflowOrganizationId: org, recordType: 'invoice', enabled: true, steps: [{ name: 'Finance', kind: 'users', userIds: [approver] }] });
  const draft = await billing.createInvoice(org, { accountId, lines: [{ description: 'Work', unitPrice: 1000 }] }, userId);
  const id = String(draft!._id);
  await expect(billing.recordPayment(id, org, { markPaid: true }, undefined, userId)).rejects.toThrow(/Send the invoice first/);
  await expect(billing.recordPayment(id, org, { amount: 100 }, undefined, userId)).rejects.toThrow(/Send the invoice first/);

  const after = await BillingInvoice.findById(id).lean();
  expect(after).toMatchObject({ status: 'draft', amountPaid: 0 });
  expect(after?.postedToAccounts).toBeFalsy();
  expect(await JournalEntry.countDocuments({ sourceType: 'invoice', sourceId: id })).toBe(0);

  // Sending still asks for approval.
  await expect(billing.updateInvoice(id, org, { status: 'sent' }, userId)).rejects.toThrow();
  expect((await BillingInvoice.findById(id).lean())?.status).toBe('draft');
});
