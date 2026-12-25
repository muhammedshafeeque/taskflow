/**
 * AUT-150: each customer payment is a record with its own date, method, reference, fees and tax withheld, posted to the
 * books on that date. One payment can settle several invoices, and what is left over is kept as the customer's credit.
 * A reversal or a refund reopens the invoices it touches and posts its own journal entry.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Organization } from '../organizations/organization.model';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { AuditLog } from '../auditLogs/auditLog.model';
import { AccountsSettings, JournalEntry, LedgerAccount } from '../ledger/ledger.models';
import { applyStarterChart } from '../ledger/ledger.service';
import { BillingInvoice } from './models/billingInvoice.model';
import { BillingPayment } from './models/billingPayment.model';
import * as billing from './billing.service';
import * as payments from './billingPayments.service';

jest.mock('../../services/email.service', () => new Proxy({}, { get: (_t, n) => (n === '__esModule' ? true : n === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let org = '';
let accountId = '';
let otherAccountId = '';
const userId = String(new mongoose.Types.ObjectId());
const codes: Record<string, string> = {};
const DAY = 86_400_000;

async function sentInvoice(amount: number, account = accountId) {
  const inv = await billing.createInvoice(org, { accountId: account, lines: [{ description: 'Work', unitPrice: amount }], status: 'sent' }, userId);
  // Posting the invoice runs in the background; wait for it so the books are in order.
  for (let i = 0; i < 50 && !(await JournalEntry.exists({ sourceType: 'invoice', sourceId: String(inv!._id) })); i++) await new Promise((r) => setTimeout(r, 20));
  return String(inv!._id);
}

const inv = async (id: string) => (await BillingInvoice.findById(id).lean())!;
const byCode = (lines: Array<{ accountId: unknown; debit?: number; credit?: number }>) =>
  Object.fromEntries(lines.map((l) => [codes[String(l.accountId)], l.debit ? l.debit : -(l.credit ?? 0)]));

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  org = String((await Organization.create({ name: 'Northwind', slug: 'aut150', createdBy: new mongoose.Types.ObjectId() }))._id);
  accountId = String((await CrmAccount.create({ taskflowOrganizationId: org, name: 'Acme' }))._id);
  otherAccountId = String((await CrmAccount.create({ taskflowOrganizationId: org, name: 'Globex' }))._id);
  await applyStarterChart(org);
  for (const a of await LedgerAccount.find({ taskflowOrganizationId: org }).lean()) codes[String(a._id)] = a.code;
});

afterAll(async () => {
  await flushAuditLogs();
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('recording a payment', () => {
  it('keeps the date, method, reference, fees and tax withheld, and posts on the payment date', async () => {
    const id = await sentInvoice(1000);
    const paidOn = new Date(Date.now() - 3 * DAY);
    const res = await billing.recordPayment(id, org, { amount: 1000, date: paidOn.toISOString(), method: 'bank_transfer', reference: 'UTR123', fees: 20, taxWithheld: 100 }, undefined, userId);
    expect(res).toMatchObject({ status: 'paid', amountPaid: 1000 });

    const [p] = await payments.listPayments(org, { invoiceId: id });
    expect(p).toMatchObject({ method: 'bank_transfer', reference: 'UTR123', amount: 1000, fees: 20, taxWithheld: 100, unappliedAmount: 0, status: 'recorded' });
    expect(new Date(p.date).toISOString()).toBe(paidOn.toISOString());

    const je = (await JournalEntry.findOne({ sourceType: 'payment', sourceId: p.journalRef }).lean())!;
    expect(new Date(je.date).toISOString()).toBe(paidOn.toISOString());
    // Bank 880, fees 20, tax withheld 100 / receivable 1000.
    expect(byCode(je.lines)).toEqual({ '1000': 880, '5200': 20, '1300': 100, '1100': -1000 });

    await flushAuditLogs();
    expect(await AuditLog.exists({ action: 'billing.payment.recorded', resourceId: String(p._id) })).toBeTruthy();
  });

  it('keeps money paid over the invoice as the customer\'s credit instead of dropping it', async () => {
    const id = await sentInvoice(300);
    await billing.recordPayment(id, org, { amount: 500, reference: 'over' }, undefined, userId);
    expect(await inv(id)).toMatchObject({ status: 'paid', amountPaid: 300 });
    const [p] = await payments.listPayments(org, { invoiceId: id });
    expect(p.unappliedAmount).toBe(200);
    expect(await payments.customerCredit(accountId, org)).toEqual([{ currency: 'USD', credit: 200, payments: 1 }]);
    // A person paying an invoice that is already settled is told, rather than making a credit by accident.
    await expect(billing.recordPayment(id, org, { amount: 10 }, undefined, userId)).rejects.toThrow(/already paid/);
  });

  it('refuses bad input', async () => {
    const id = await sentInvoice(100);
    await expect(billing.recordPayment(id, org, { amount: 100, fees: 80, taxWithheld: 30 }, undefined, userId)).rejects.toThrow(/Fees and tax withheld/);
    await expect(billing.recordPayment(id, org, { amount: 100, method: 'barter' }, undefined, userId)).rejects.toThrow(/Method must be/);
    await expect(billing.recordPayment(id, org, { amount: 100, date: new Date(Date.now() + 5 * DAY).toISOString() }, undefined, userId)).rejects.toThrow(/future/);
    expect((await inv(id)).amountPaid).toBe(0);
  });
});

describe('one payment for several invoices', () => {
  it('splits across invoices of one customer and keeps the rest as credit', async () => {
    const a = await sentInvoice(400);
    const b = await sentInvoice(600);
    const p = await payments.createPayment(org, { accountId, amount: 1200, reference: 'BULK', allocations: [{ invoiceId: a, amount: 400 }, { invoiceId: b, amount: 500 }] }, { actorUserId: userId });
    expect(p.unappliedAmount).toBe(300);
    expect(await inv(a)).toMatchObject({ status: 'paid', amountPaid: 400 });
    expect(await inv(b)).toMatchObject({ status: 'sent', amountPaid: 500 });

    // The credit pays the rest of b later; no new journal, it stays in receivables.
    const journals = await JournalEntry.countDocuments({ taskflowOrganizationId: org });
    const applied = await payments.applyPaymentCredit(String(p._id), org, { allocations: [{ invoiceId: b, amount: 100 }] }, userId);
    expect(applied.unappliedAmount).toBe(200);
    expect(await inv(b)).toMatchObject({ status: 'paid', amountPaid: 600 });
    expect(await JournalEntry.countDocuments({ taskflowOrganizationId: org })).toBe(journals);
    await expect(payments.applyPaymentCredit(String(p._id), org, { allocations: [{ invoiceId: b, amount: 1 }] }, userId)).rejects.toThrow(/paid/);
  });

  it('refuses another customer\'s invoice, more than is open, and more than was paid', async () => {
    const mine = await sentInvoice(100);
    const theirs = await sentInvoice(100, otherAccountId);
    await expect(payments.createPayment(org, { accountId, amount: 200, allocations: [{ invoiceId: mine, amount: 100 }, { invoiceId: theirs, amount: 100 }] })).rejects.toThrow(/another customer/);
    await expect(payments.createPayment(org, { accountId, amount: 500, allocations: [{ invoiceId: mine, amount: 150 }] })).rejects.toThrow(/only 100/);
    await expect(payments.createPayment(org, { accountId, amount: 50, allocations: [{ invoiceId: mine, amount: 100 }] })).rejects.toThrow(/more than the payment/);
    expect((await inv(mine)).amountPaid).toBe(0);
    expect(await BillingPayment.countDocuments({ 'allocations.invoiceId': { $in: [mine, theirs] } })).toBe(0);
  });

  it('never takes an invoice past its total when two payments land at once', async () => {
    const id = await sentInvoice(100);
    const results = await Promise.allSettled([
      payments.createPayment(org, { accountId, amount: 100, allocations: [{ invoiceId: id, amount: 100 }] }),
      payments.createPayment(org, { accountId, amount: 100, allocations: [{ invoiceId: id, amount: 100 }] }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await inv(id)).amountPaid).toBe(100);
    expect(await BillingPayment.countDocuments({ 'allocations.invoiceId': id })).toBe(1);
  });
});

describe('reversing and refunding', () => {
  it('reverses a payment: the invoice reopens and a reversing entry is posted', async () => {
    const id = await sentInvoice(500);
    await BillingInvoice.updateOne({ _id: id }, { $set: { dueDate: new Date(Date.now() - DAY) } });
    await billing.recordPayment(id, org, { amount: 500, method: 'cheque', reference: 'CHQ-9' }, undefined, userId);
    const [p] = await payments.listPayments(org, { invoiceId: id });
    await expect(payments.reversePayment(String(p._id), org, {}, userId)).rejects.toThrow(/reason/);
    const reversed = await payments.reversePayment(String(p._id), org, { reason: 'Cheque bounced' }, userId);
    expect(reversed.status).toBe('reversed');
    // Past its due date, so it is overdue again.
    expect(await inv(id)).toMatchObject({ status: 'overdue', amountPaid: 0 });
    // The customer's statement sees the payment and its reversal as dated lines.
    expect((await inv(id)).payments!.map((l) => l.amount)).toEqual([500, -500]);
    const original = (await JournalEntry.findOne({ sourceType: 'payment', sourceId: p.journalRef }).lean())!;
    const reversal = (await JournalEntry.findOne({ sourceType: 'reversal', sourceId: String(original._id) }).lean())!;
    // The payment's entry stays as history, linked to its reversing entry.
    expect(original.status).toBe('posted');
    expect(String(original.reversedById)).toBe(String(reversal._id));
    expect(byCode(reversal.lines)).toEqual({ '1000': -500, '1100': 500 });
    await expect(payments.reversePayment(String(p._id), org, { reason: 'again' }, userId)).rejects.toThrow(/already reversed/);
    // It still lists on the invoice, as reversed.
    expect((await payments.listPayments(org, { invoiceId: id }))[0].status).toBe('reversed');
  });

  it('refunds credit first, then reopens the invoice; posts DR receivable / CR bank', async () => {
    const id = await sentInvoice(400);
    await billing.recordPayment(id, org, { amount: 500 }, undefined, userId);
    const [p] = await payments.listPayments(org, { invoiceId: id });
    expect(p.unappliedAmount).toBe(100);

    const first = await payments.refundPayment(String(p._id), org, { amount: 150, reason: 'Paid twice', reference: 'RF-1' }, userId);
    expect(first).toMatchObject({ unappliedAmount: 0, refundedAmount: 150, status: 'recorded' });
    expect(await inv(id)).toMatchObject({ status: 'sent', amountPaid: 350 });
    const je = (await JournalEntry.findOne({ sourceType: 'payment_refund', sourceId: `${p.journalRef}:refund:1` }).lean())!;
    expect(byCode(je.lines)).toEqual({ '1100': 150, '1000': -150 });

    await expect(payments.refundPayment(String(p._id), org, { amount: 400, reason: 'too much' }, userId)).rejects.toThrow(/Only 350/);
    // Once part is refunded it can't be reversed, only refunded.
    await expect(payments.reversePayment(String(p._id), org, { reason: 'x' }, userId)).rejects.toThrow(/refund the rest/i);
    const all = await payments.refundPayment(String(p._id), org, { amount: 350, reason: 'Cancelled order' }, userId);
    expect(all.status).toBe('refunded');
    expect(await inv(id)).toMatchObject({ amountPaid: 0 });
  });
});

describe('payments from other places', () => {
  it('a matched bank line posts to that bank account and day, under the bank line ref', async () => {
    const id = await sentInvoice(250);
    const bank2 = await LedgerAccount.create({ taskflowOrganizationId: org, code: '1010', name: 'Second bank', type: 'asset' });
    codes[String(bank2._id)] = '1010';
    const day = new Date(Date.now() - 2 * DAY);
    await billing.recordPayment(id, org, { amount: 250 }, { bank: bank2._id, date: day, ref: 'bank:line1:x' }, userId);
    const [p] = await payments.listPayments(org, { invoiceId: id });
    expect(p).toMatchObject({ source: 'bank_match', journalRef: 'bank:line1:x' });
    const je = (await JournalEntry.findOne({ sourceType: 'payment', sourceId: 'bank:line1:x' }).lean())!;
    expect(byCode(je.lines)).toEqual({ '1010': 250, '1100': -250 });
  });

  it('fees and tax withheld need an account to post to', async () => {
    const id = await sentInvoice(100);
    await AccountsSettings.updateOne({ taskflowOrganizationId: org }, { $unset: { 'accountMap.taxWithheld': 1 } });
    await expect(billing.recordPayment(id, org, { amount: 100, taxWithheld: 10 }, undefined, userId)).rejects.toThrow(/tax withheld by customers/);
    expect((await inv(id)).amountPaid).toBe(0);
  });
});
