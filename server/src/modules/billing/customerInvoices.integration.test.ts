import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { listPortalInvoices, getPortalInvoice, portalStatement, payPortalInvoice } from './customerInvoices.service';
import { createInvoice, recordPayment, updateInvoice } from './billing.service';
import { BillingInvoice } from './models/billingInvoice.model';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { CustomerOrg } from '../customer-portal/customer-org/customerOrg.model';
import { CreditNote } from '../ledger/ledger.models';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const ws = new mongoose.Types.ObjectId();
const otherWs = new mongoose.Types.ObjectId();
const user = new mongoose.Types.ObjectId();
let mongo: MongoMemoryServer;
let acme = { org: '', account: '' };
let globex = { org: '', account: '' };

async function company(name: string, workspace = ws) {
  const org = await CustomerOrg.create({ name, slug: name.toLowerCase(), taskflowOrganizationId: workspace, contactEmail: `${name.toLowerCase()}@example.com`, createdBy: user });
  const account = await CrmAccount.create({ taskflowOrganizationId: workspace, name, customerOrgId: org._id });
  return { org: String(org._id), account: String(account._id) };
}

async function sentInvoice(accountId: string, amount: number, extra: Record<string, unknown> = {}) {
  const inv = await createInvoice(String(ws), { accountId, currency: 'INR', lines: [{ description: 'Work', quantity: 1, unitPrice: amount }], ...extra });
  return updateInvoice(String(inv!._id), String(ws), { status: 'sent' }, String(user));
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  acme = await company('Acme');
  globex = await company('Globex');
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

const cu = (org: string) => ({ id: String(new mongoose.Types.ObjectId()), orgId: org, email: 'buyer@example.com' });

describe('customer portal invoices (AUT-153)', () => {
  it("shows the organisation's sent, overdue and paid invoices, never drafts or another company's", async () => {
    const sent = await sentInvoice(acme.account, 100);
    await createInvoice(String(ws), { accountId: acme.account, currency: 'INR', lines: [{ description: 'Draft', unitPrice: 50 }] });
    await sentInvoice(globex.account, 70);
    const overdue = await sentInvoice(acme.account, 40, { dueDate: '2020-01-01', issueDate: '2019-12-01' });

    const { invoices, owed } = await listPortalInvoices(cu(acme.org));
    expect(invoices.map((i) => i.number).sort()).toEqual([sent!.number, overdue!.number].sort());
    expect(invoices.find((i) => i._id === String(overdue!._id))!.status).toBe('overdue');
    expect(owed).toEqual([{ currency: 'INR', balance: 140, overdue: 40 }]);
    await expect(getPortalInvoice(String((await BillingInvoice.findOne({ accountId: globex.account }))!._id), cu(acme.org))).rejects.toMatchObject({ statusCode: 404 });
  });

  it('an invoice made out to another portal company stays hidden even on a shared account', async () => {
    await sentInvoice(acme.account, 100, { customerOrgId: globex.org });
    expect((await listPortalInvoices(cu(acme.org))).invoices).toHaveLength(0);
    expect((await listPortalInvoices(cu(globex.org))).invoices).toHaveLength(1);
  });

  it('follows the account mapping when the invoice names no portal company', async () => {
    const inv = await sentInvoice(acme.account, 100);
    await BillingInvoice.updateOne({ _id: inv!._id }, { $unset: { customerOrgId: 1 } });
    expect((await listPortalInvoices(cu(acme.org))).invoices).toHaveLength(1);
    // A company of another workspace never reaches this workspace's invoices.
    const stranger = await company('Initech', otherWs);
    expect((await listPortalInvoices(cu(stranger.org))).invoices).toHaveLength(0);
  });

  it('opens an invoice without internal fields', async () => {
    const inv = await sentInvoice(acme.account, 100, { notes: 'Bank: see letterhead' });
    const view = (await getPortalInvoice(String(inv!._id), cu(acme.org))) as Record<string, unknown>;
    expect(view).toMatchObject({ number: inv!.number, total: 100, balance: 100, notes: 'Bank: see letterhead' });
    for (const k of ['createdBy', 'paymentRefs', 'postedToAccounts', 'taxNeedsReview']) expect(view).not.toHaveProperty(k);
    expect((view.lines as Record<string, unknown>[])[0]).not.toHaveProperty('sourceId');
  });

  it('statement: brought forward, invoices, payments and credit notes, balance due', async () => {
    const old = await sentInvoice(acme.account, 300, { issueDate: '2025-01-10' });
    await recordPayment(String(old!._id), String(ws), { amount: 100, paidDate: '2025-02-01' });
    const recent = await sentInvoice(acme.account, 200, { issueDate: '2026-11-01' });
    await recordPayment(String(recent!._id), String(ws), { amount: 50, paidDate: '2026-11-15' });
    await CreditNote.create({ taskflowOrganizationId: ws, number: 'CN-00001', invoiceId: recent!._id, date: new Date('2026-11-20'), amount: 20, currency: 'INR' });
    await BillingInvoice.updateOne({ _id: recent!._id }, { $set: { amountCredited: 20 } });

    const { statements } = await portalStatement(cu(acme.org), { from: '2026-01-01', to: '2026-12-31' });
    expect(statements).toHaveLength(1);
    const s = statements[0];
    expect(s.openingBalance).toBe(200);
    expect(s.entries.map((e) => [e.type, e.debit, e.credit, e.balance])).toEqual([
      ['invoice', 200, 0, 400],
      ['payment', 0, 50, 350],
      ['credit_note', 0, 20, 330],
    ]);
    expect(s.balanceDue).toBe(330);
    await expect(portalStatement(cu(acme.org), { from: '2026-12-31', to: '2026-01-01' })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('a payment and a credit note that together cover the invoice mark it paid', async () => {
    const inv = await sentInvoice(acme.account, 100);
    await BillingInvoice.updateOne({ _id: inv!._id }, { $set: { amountCredited: 30 } });
    const paid = await recordPayment(String(inv!._id), String(ws), { amount: 70 });
    expect(paid!.status).toBe('paid');
  });

  it('paying needs online payments to be set up', async () => {
    const inv = await sentInvoice(acme.account, 100);
    await expect(payPortalInvoice(String(inv!._id), cu(acme.org))).rejects.toMatchObject({ statusCode: 503 });
    await expect(payPortalInvoice(String(inv!._id), cu(globex.org))).rejects.toMatchObject({ statusCode: 404 });
  });
});
