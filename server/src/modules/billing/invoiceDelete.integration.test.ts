/**
 * AUT-147: only a draft that was never sent, posted, paid or credited can be deleted, and the delete is in the audit
 * log. A subscription that has invoices is cancelled instead of deleted.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Organization } from '../organizations/organization.model';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { AuditLog } from '../auditLogs/auditLog.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { BillingInvoice } from './models/billingInvoice.model';
import { BillingSubscription } from './models/billingSubscription.model';
import * as billing from './billing.service';

jest.mock('../../services/email.service', () => new Proxy({}, { get: (_t, n) => (n === '__esModule' ? true : n === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let org = '';
let accountId = '';
const userId = String(new mongoose.Types.ObjectId());
const lines = [{ description: 'Work', unitPrice: 1000 }];

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  org = String((await Organization.create({ name: 'Northwind', slug: 'aut147', createdBy: new mongoose.Types.ObjectId() }))._id);
  accountId = String((await CrmAccount.create({ taskflowOrganizationId: org, name: 'Acme' }))._id);
});

afterAll(async () => {
  await flushAuditLogs();
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('deleting an invoice', () => {
  it('deletes a fresh draft and records who did it', async () => {
    const draft = await billing.createInvoice(org, { accountId, lines }, userId);
    const id = String(draft!._id);
    await expect(billing.deleteInvoice(id, org, userId)).resolves.toEqual({ deleted: true });
    expect(await BillingInvoice.findById(id)).toBeNull();
    await flushAuditLogs();
    const log = await AuditLog.findOne({ resourceType: 'invoice', resourceId: id, action: 'billing.invoice.deleted' }).lean();
    expect(String(log?.user)).toBe(userId);
  });

  it('refuses sent, overdue and part-paid invoices', async () => {
    const sent = await billing.createInvoice(org, { accountId, lines, status: 'sent' }, userId);
    const id = String(sent!._id);
    await expect(billing.deleteInvoice(id, org, userId)).rejects.toThrow(/Only a draft can be deleted/);
    await billing.recordPayment(id, org, { amount: 200 }, undefined, userId);
    await expect(billing.deleteInvoice(id, org, userId)).rejects.toThrow(/Void it/);
    await BillingInvoice.updateOne({ _id: id }, { $set: { status: 'overdue' } });
    await expect(billing.deleteInvoice(id, org, userId)).rejects.toThrow(/Only a draft/);
    expect(await BillingInvoice.findById(id)).not.toBeNull();
  });

  it('refuses a draft that already carries a payment or a payment link', async () => {
    const draft = await billing.createInvoice(org, { accountId, lines }, userId);
    const id = String(draft!._id);
    await BillingInvoice.updateOne({ _id: id }, { $set: { paymentRefs: ['pi_1'] } });
    await expect(billing.deleteInvoice(id, org, userId)).rejects.toThrow(/already has payments/);
  });
});

describe('deleting a subscription', () => {
  const sub = (name: string) =>
    BillingSubscription.create({ taskflowOrganizationId: org, accountId, name, amount: 100, startDate: new Date(), nextBillingDate: new Date() });

  it('deletes one with no invoices', async () => {
    const s = await sub('Plain');
    await expect(billing.deleteSubscription(String(s._id), org, userId)).resolves.toEqual({ deleted: true });
    expect(await BillingSubscription.findById(s._id)).toBeNull();
  });

  it('cancels one that has invoices, and keeps it from being invoiced again', async () => {
    const s = await sub('Hosting');
    const inv = await billing.generateSubscriptionInvoice(String(s._id), org, userId);
    const res = await billing.deleteSubscription(String(s._id), org, userId);
    expect(res).toMatchObject({ deleted: false, cancelled: true });
    const kept = await BillingSubscription.findById(s._id).lean();
    expect(kept).toMatchObject({ status: 'cancelled', autoRenew: false });
    expect(String((await BillingInvoice.findById(inv!._id).lean())?.subscriptionId)).toBe(String(s._id));
    await expect(billing.generateSubscriptionInvoice(String(s._id), org, userId)).rejects.toThrow(/cancelled/);
  });
});
