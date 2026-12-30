/**
 * AUT-145: once an invoice is sent its lines, customer and currency stay as sent; what was paid and what is posted
 * change only through payments and posting; status follows the allowed moves (paid only by a payment, void with a
 * reason); and every change, payment and void is in the audit log with who made it.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Organization } from '../organizations/organization.model';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { AuditLog } from '../auditLogs/auditLog.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { BillingInvoice } from './models/billingInvoice.model';
import * as billing from './billing.service';

jest.mock('../../services/email.service', () => new Proxy({}, { get: (_t, n) => (n === '__esModule' ? true : n === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let org = '';
let accountId = '';
const userId = String(new mongoose.Types.ObjectId());
const line = (unitPrice: number) => ({ description: 'Design work', quantity: 1, unitPrice });

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  org = String((await Organization.create({ name: 'Northwind', slug: 'aut145', createdBy: new mongoose.Types.ObjectId() }))._id);
  accountId = String((await CrmAccount.create({ taskflowOrganizationId: org, name: 'Acme' }))._id);
});

afterAll(async () => {
  await flushAuditLogs();
  await mongoose.disconnect();
  await mongo?.stop();
});

const audits = async (id: string) => {
  await flushAuditLogs();
  return AuditLog.find({ resourceType: 'invoice', resourceId: id }).sort({ createdAt: 1 }).lean();
};

describe('creating an invoice', () => {
  it('makes a draft or a sent invoice, never a paid one, and never with a typed payment', async () => {
    await expect(billing.createInvoice(org, { accountId, lines: [line(100)], status: 'paid' }, userId)).rejects.toThrow(/draft or sent/);
    await expect(billing.createInvoice(org, { accountId, lines: [line(100)], amountPaid: 100 }, userId)).rejects.toThrow(/Record a payment/);
    const inv = await billing.createInvoice(org, { accountId, lines: [line(100)] }, userId);
    expect(inv).toMatchObject({ status: 'draft', amountPaid: 0 });
    expect((await audits(String(inv!._id))).map((a) => a.action)).toEqual(['billing.invoice.created']);
  });
});

describe('a sent invoice', () => {
  let id = '';

  beforeAll(async () => {
    const draft = await billing.createInvoice(org, { accountId, lines: [line(1000)] }, userId);
    id = String(draft!._id);
    // A draft's lines can still change.
    const edited = await billing.updateInvoice(id, org, { lines: [line(1200)] }, userId);
    expect(edited!.total).toBe(1200);
    const sent = await billing.updateInvoice(id, org, { status: 'sent' }, userId);
    expect(sent!.status).toBe('sent');
  });

  it('keeps its lines, customer and currency', async () => {
    await expect(billing.updateInvoice(id, org, { lines: [line(10)] }, userId)).rejects.toThrow(/sent invoice's lines can't change/);
    const other = String((await CrmAccount.create({ taskflowOrganizationId: org, name: 'Globex' }))._id);
    await expect(billing.updateInvoice(id, org, { accountId: other }, userId)).rejects.toThrow(/account can't change/);
    await expect(billing.updateInvoice(id, org, { currency: 'EUR' }, userId)).rejects.toThrow(/currency can't change/);
    expect((await BillingInvoice.findById(id).lean())!.total).toBe(1200);
  });

  it('keeps its issue date and tax code, but its due date can still change (AUT-305)', async () => {
    const current = (await BillingInvoice.findById(id).lean())!;
    await expect(billing.updateInvoice(id, org, { issueDate: '2025-01-01' }, userId)).rejects.toThrow(/sent invoice's issue date can't change. Issue a credit note, or void it/);
    await expect(billing.updateInvoice(id, org, { taxCode: 'X' }, userId)).rejects.toThrow(/sent invoice's tax code can't change/);
    // The same day and the same code sent back are not a change.
    const due = new Date(Date.now() + 40 * 24 * 60 * 60 * 1000);
    const saved = await billing.updateInvoice(
      id,
      org,
      { issueDate: new Date(current.issueDate).toISOString().slice(0, 10), taxCode: current.taxCode ?? '', dueDate: due.toISOString() },
      userId
    );
    expect(new Date(saved!.issueDate).getTime()).toBe(new Date(current.issueDate).getTime());
    expect(new Date(saved!.dueDate!).toISOString().slice(0, 10)).toBe(due.toISOString().slice(0, 10));
  });

  it('takes no typed payment, posting or paid status', async () => {
    await expect(billing.updateInvoice(id, org, { amountPaid: 10 }, userId)).rejects.toThrow(/Record a payment/);
    await expect(billing.updateInvoice(id, org, { status: 'paid' }, userId)).rejects.toThrow(/Record the payment/);
    const posted = Boolean((await BillingInvoice.findById(id).lean())!.postedToAccounts);
    await expect(billing.updateInvoice(id, org, { postedToAccounts: !posted }, userId)).rejects.toThrow(/posted to the books/);
    await expect(billing.updateInvoice(id, org, { status: 'draft' }, userId)).rejects.toThrow(/can't go from sent to draft/);
  });

  it('still takes its notes, with the same lines sent back unchanged, and logs the edit', async () => {
    const current = (await BillingInvoice.findById(id).lean())!;
    const saved = await billing.updateInvoice(id, org, { notes: 'PO arrived', lines: current.lines, amountPaid: 0, currency: current.currency }, userId);
    expect(saved!.notes).toBe('PO arrived');
    const edit = (await audits(id)).filter((a) => a.action === 'billing.invoice.updated').pop();
    expect(String(edit!.user)).toBe(userId);
    expect((edit!.meta as { changed: string[] }).changed).toEqual(['notes']);
  });

  it('records payments in the audit log', async () => {
    const paid = await billing.recordPayment(id, org, { amount: 200 }, undefined, userId);
    expect(paid).toMatchObject({ amountPaid: 200, status: 'sent' });
    const pay = (await audits(id)).find((a) => a.action === 'billing.invoice.payment');
    expect(pay!.meta).toMatchObject({ amount: 200, amountPaid: 200 });
  });

  it('is voided only with a reason, and stays void', async () => {
    await expect(billing.updateInvoice(id, org, { status: 'void' }, userId)).rejects.toThrow(/reason/);
    // 200 was paid on it, so the person confirms that money stays as the customer's credit (AUT-307).
    await expect(billing.updateInvoice(id, org, { status: 'void', voidReason: 'Billed to the wrong entity' }, userId)).rejects.toThrow(/customer's credit/);
    const voided = await billing.updateInvoice(id, org, { status: 'void', voidReason: 'Billed to the wrong entity', paymentsTo: 'credit' }, userId);
    expect(voided).toMatchObject({ status: 'void', voidReason: 'Billed to the wrong entity' });
    expect(voided!.voidedAt).toBeTruthy();
    const change = (await audits(id)).filter((a) => a.action === 'billing.invoice.status').pop();
    expect(change!.meta).toMatchObject({ from: 'sent', to: 'void', reason: 'Billed to the wrong entity' });
    await expect(billing.updateInvoice(id, org, { status: 'sent' }, userId)).rejects.toThrow(/void invoice cannot be changed back/);
  });
});
