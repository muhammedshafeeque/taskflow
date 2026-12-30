/**
 * AUT-307 and AUT-309: an invoice with payments on it is voided only when the person confirms what was paid stays as
 * the customer's credit. The payments then carry that credit, to put on the new invoice or refund, the void invoice
 * shows nothing paid, and receivables in the books are the customer's credit, not a balance with no invoice behind it.
 * An invoice with credit notes is credited for the rest instead of voided.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Organization } from '../organizations/organization.model';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { AuditLog } from '../auditLogs/auditLog.model';
import { JournalEntry, LedgerAccount } from '../ledger/ledger.models';
import { applyStarterChart } from '../ledger/ledger.service';
import * as payables from '../ledger/payables.service';
import { BillingInvoice } from './models/billingInvoice.model';
import * as billing from './billing.service';
import * as payments from './billingPayments.service';

jest.mock('../../services/email.service', () => new Proxy({}, { get: (_t, n) => (n === '__esModule' ? true : n === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let org = '';
let accountId = '';
let receivable = '';
const userId = String(new mongoose.Types.ObjectId());

async function sentInvoice(amount: number) {
  const inv = await billing.createInvoice(org, { accountId, lines: [{ description: 'Work', unitPrice: amount }], status: 'sent' }, userId);
  for (let i = 0; i < 50 && !(await JournalEntry.exists({ sourceType: 'invoice', sourceId: String(inv!._id) })); i++) await new Promise((r) => setTimeout(r, 20));
  return String(inv!._id);
}

const inv = async (id: string) => (await BillingInvoice.findById(id).lean())!;

/** Receivables in the books: debits less credits of posted entries. */
async function receivables() {
  const entries = await JournalEntry.find({ taskflowOrganizationId: org, status: 'posted' }).lean();
  let n = 0;
  for (const e of entries) for (const l of e.lines) if (String(l.accountId) === receivable) n += (l.debit ?? 0) - (l.credit ?? 0);
  return Math.round(n * 100) / 100;
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  // The unique index that keeps one posted entry per source, as in a running server.
  await JournalEntry.syncIndexes();
  org = String((await Organization.create({ name: 'Northwind', slug: 'aut307', createdBy: new mongoose.Types.ObjectId() }))._id);
  accountId = String((await CrmAccount.create({ taskflowOrganizationId: org, name: 'Acme' }))._id);
  await applyStarterChart(org);
  receivable = String((await LedgerAccount.findOne({ taskflowOrganizationId: org, code: '1100' }).lean())!._id);
});

afterAll(async () => {
  await flushAuditLogs();
  await mongoose.disconnect();
  await mongo?.stop();
});

it('asks before voiding an invoice with payments, then moves what was paid to the customer\'s credit', async () => {
  const id = await sentInvoice(1000);
  await billing.recordPayment(id, org, { amount: 400, reference: 'part' }, undefined, userId);
  expect(await receivables()).toBe(600);

  await expect(billing.updateInvoice(id, org, { status: 'void', voidReason: 'Wrong entity' }, userId)).rejects.toThrow(/400 INR was paid on this invoice|400 .* was paid on this invoice/);
  expect((await inv(id)).status).toBe('sent');

  const voided = await billing.updateInvoice(id, org, { status: 'void', voidReason: 'Wrong entity', paymentsTo: 'credit' }, userId);
  expect(voided).toMatchObject({ status: 'void', amountPaid: 0 });
  // The void invoice's own list shows the money leaving it.
  expect((await inv(id)).payments!.map((p) => p.amount)).toEqual([400, -400]);

  const [p] = await payments.listPayments(org, { invoiceId: id });
  expect(p).toMatchObject({ status: 'recorded', unappliedAmount: 400 });
  expect(p.allocations[0]).toMatchObject({ amount: 400, returned: 400 });
  expect((await payments.customerCredit(accountId, org))[0]).toMatchObject({ credit: 400, payments: 1 });
  // The invoice's entry is out of the books; what is left in receivables is the customer's 400 of credit.
  expect(await receivables()).toBe(-400);

  await flushAuditLogs();
  expect(await AuditLog.exists({ action: 'billing.invoice.payments_to_credit', resourceId: id })).toBeTruthy();
  expect(await AuditLog.exists({ action: 'billing.payment.credit_from_void', resourceId: String(p._id) })).toBeTruthy();

  // The credit goes on the replacement invoice, and the books come back to what is still owed.
  const replacement = await sentInvoice(1000);
  await payments.applyPaymentCredit(String(p._id), org, { allocations: [{ invoiceId: replacement, amount: 400 }] }, userId);
  expect(await inv(replacement)).toMatchObject({ amountPaid: 400, status: 'sent' });
  expect(await receivables()).toBe(600);
});

it('voids a fully paid invoice and lets the credit be refunded', async () => {
  const id = await sentInvoice(500);
  await billing.recordPayment(id, org, { amount: 500, reference: 'full' }, undefined, userId);
  expect((await inv(id)).status).toBe('paid');
  const before = await receivables();
  await billing.updateInvoice(id, org, { status: 'void', voidReason: 'Cancelled order', paymentsTo: 'credit' }, userId);
  expect(await inv(id)).toMatchObject({ status: 'void', amountPaid: 0 });
  const [p] = await payments.listPayments(org, { invoiceId: id });
  expect(p.unappliedAmount).toBe(500);
  expect(await receivables()).toBe(before - 500);

  const refunded = await payments.refundPayment(String(p._id), org, { amount: 500, reason: 'Order cancelled' }, userId);
  expect(refunded).toMatchObject({ status: 'refunded', unappliedAmount: 0 });
  // The void invoice is not reopened by the refund.
  expect(await inv(id)).toMatchObject({ status: 'void', amountPaid: 0 });
  expect(await receivables()).toBe(before);
});

it('voids an invoice with nothing paid without asking', async () => {
  const id = await sentInvoice(200);
  await expect(billing.updateInvoice(id, org, { status: 'void', voidReason: 'Duplicate' }, userId)).resolves.toMatchObject({ status: 'void' });
});

it('refuses to void an invoice with credit notes', async () => {
  const id = await sentInvoice(800);
  await payables.createCreditNote(org, { invoiceId: id, amount: 100, reason: 'Discount' }, userId);
  await expect(billing.updateInvoice(id, org, { status: 'void', voidReason: 'Wrong', paymentsTo: 'credit' }, userId)).rejects.toThrow(/credited by credit notes.*Issue a credit note for the rest/);
  expect((await inv(id)).status).toBe('sent');
});

it('refuses when part of what was paid has no payment record to move', async () => {
  const id = await sentInvoice(300);
  // An old invoice paid before the payment register kept records.
  await BillingInvoice.updateOne({ _id: id }, { $set: { amountPaid: 300, status: 'paid' } });
  await expect(billing.updateInvoice(id, org, { status: 'void', voidReason: 'Wrong', paymentsTo: 'credit' }, userId)).rejects.toThrow(/Reverse or refund the payment first/);
  expect((await inv(id)).status).toBe('paid');
});
