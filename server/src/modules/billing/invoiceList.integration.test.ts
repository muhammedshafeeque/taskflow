/**
 * AUT-156: the invoice list is paged and filtered on the server, exports with the same filters as CSV or Excel, and
 * a receivables ageing report shows what each customer owes by how far past due, per currency.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Organization } from '../organizations/organization.model';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { BillingInvoice } from './models/billingInvoice.model';
import * as billing from './billing.service';
import * as list from './invoiceList.service';
import { CurrencyExchangeRate } from '../core/models/currencyExchangeRate.model';

jest.mock('../../services/email.service', () => new Proxy({}, { get: (_t, n) => (n === '__esModule' ? true : n === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let org = '';
let otherOrg = '';
let acme = '';
let globex = '';
const DAY = 86_400_000;
const now = Date.now();

async function make(account: string, total: number, o: { currency?: string; status?: string; issueDaysAgo?: number; dueDaysAgo?: number; paid?: number; poNumber?: string } = {}) {
  const inv = await BillingInvoice.create({
    taskflowOrganizationId: org,
    accountId: account,
    number: `T-${new mongoose.Types.ObjectId().toString().slice(-8)}`,
    status: o.status ?? 'sent',
    issueDate: new Date(now - (o.issueDaysAgo ?? 10) * DAY),
    dueDate: o.dueDaysAgo === undefined ? undefined : new Date(now - o.dueDaysAgo * DAY),
    currency: o.currency ?? 'USD',
    subtotal: total,
    taxTotal: 0,
    total,
    amountPaid: o.paid ?? 0,
    poNumber: o.poNumber,
    lines: [{ description: 'Work', quantity: 1, unitPrice: total, amount: total }],
  });
  return inv;
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  org = String((await Organization.create({ name: 'Northwind', slug: 'aut156', createdBy: new mongoose.Types.ObjectId() }))._id);
  otherOrg = String((await Organization.create({ name: 'Other', slug: 'aut156b', createdBy: new mongoose.Types.ObjectId() }))._id);
  acme = String((await CrmAccount.create({ taskflowOrganizationId: org, name: 'Acme' }))._id);
  globex = String((await CrmAccount.create({ taskflowOrganizationId: org, name: 'Globex' }))._id);
  // Ageing: Acme owes 100 not yet due, 200 at 10 days, 300 at 45, 400 at 75, 500 at 120. Globex owes EUR 50 at 5 days.
  await make(acme, 100, { dueDaysAgo: -5 });
  await make(acme, 200, { dueDaysAgo: 10, poNumber: 'PO-7781' });
  await make(acme, 300, { dueDaysAgo: 45, status: 'overdue' });
  await make(acme, 400, { dueDaysAgo: 75, status: 'overdue' });
  await make(acme, 600, { dueDaysAgo: 120, status: 'overdue', paid: 100 });
  await make(globex, 50, { dueDaysAgo: 5, currency: 'EUR' });
  // Not owed: paid, draft and void invoices.
  await make(acme, 999, { status: 'paid', paid: 999, dueDaysAgo: 30 });
  await make(acme, 999, { status: 'draft', issueDaysAgo: 1 });
  await make(acme, 999, { status: 'void', dueDaysAgo: 30 });
  // Another workspace's invoice never shows.
  await BillingInvoice.create({ taskflowOrganizationId: otherOrg, accountId: acme, number: 'X-1', status: 'sent', issueDate: new Date(), currency: 'USD', subtotal: 7, taxTotal: 0, total: 7, lines: [] });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('the list', () => {
  it('pages, with page, limit and total', async () => {
    const first = await billing.listInvoices(org, { limit: 4 });
    expect(first.rows).toHaveLength(4);
    expect(first.pagination).toEqual({ page: 1, limit: 4, total: 9, totalPages: 3 });
    const last = await billing.listInvoices(org, { limit: 4, page: 3 });
    expect(last.rows).toHaveLength(1);
    // Newest first, and the account is filled in.
    expect((first.rows[0].accountId as { name?: string }).name).toBeDefined();
    expect((await billing.listInvoices(org, { limit: 1000 })).pagination.limit).toBe(200);
  });

  it('filters by status, account, currency, dates and number or PO', async () => {
    const count = async (q: Record<string, unknown>) => (await billing.listInvoices(org, q)).pagination.total;
    expect(await count({ status: 'overdue' })).toBe(3);
    expect(await count({ status: 'sent,overdue' })).toBe(6);
    expect(await count({ accountId: globex })).toBe(1);
    expect(await count({ currency: 'eur' })).toBe(1);
    expect(await count({ q: 'po-7781' })).toBe(1);
    expect(await count({ issueFrom: new Date(now - 2 * DAY).toISOString().slice(0, 10) })).toBe(1);
    expect(await count({ dueFrom: new Date(now - 50 * DAY).toISOString(), dueTo: new Date(now - 40 * DAY).toISOString() })).toBe(1);
    // Past due and unpaid, even while still marked sent.
    expect(await count({ overdue: 'true' })).toBe(5);
    await expect(billing.listInvoices(org, { status: 'lost' })).rejects.toThrow(/Unknown status/);
    await expect(billing.listInvoices(org, { issueFrom: 'soon' })).rejects.toThrow(/not a valid date/);
    await expect(billing.listInvoices(org, { accountId: 'x' })).rejects.toThrow(/Unknown account/);
    // A search for regex characters is taken literally.
    expect(await count({ q: '.*' })).toBe(0);
  });
});

describe('export', () => {
  it('writes the filtered invoices as CSV, with formula-looking cells made safe', async () => {
    await make(acme, 10, { dueDaysAgo: 1, poNumber: '=HYPERLINK("http://x")' });
    const rows = await list.exportRows(org, { accountId: acme, status: 'sent' });
    const csv = list.toCsv(rows);
    const lines = csv.trim().split('\r\n');
    expect(lines[0]).toBe('Number,Status,Customer,Project,PO number,Issue date,Due date,Currency,Subtotal,Tax,Total,Paid,Credited,Balance');
    expect(lines).toHaveLength(1 + rows.length);
    expect(csv).toContain('PO-7781');
    expect(csv).toContain(`"'=HYPERLINK(""http://x"")"`);
    expect(csv).not.toContain('Globex');
  });

  it('writes Excel too', async () => {
    const buf = await list.toXlsx(await list.exportRows(org, {}));
    expect(buf.subarray(0, 2).toString()).toBe('PK');
  });
});

describe('receivables ageing', () => {
  it('buckets what is owed by days past due, per customer and currency', async () => {
    await BillingInvoice.deleteMany({ poNumber: '=HYPERLINK("http://x")' });
    const r = await list.receivablesAgeing(org);
    const a = r.rows.find((x) => x.accountName === 'Acme')!;
    expect(a).toMatchObject({ currency: 'USD', current: 100, d1_30: 200, d31_60: 300, d61_90: 400, d90_plus: 500, total: 1500, invoices: 5 });
    const g = r.rows.find((x) => x.accountName === 'Globex')!;
    expect(g).toMatchObject({ currency: 'EUR', d1_30: 50, total: 50 });
    // Currencies are never added together.
    expect(r.totals).toEqual([
      expect.objectContaining({ currency: 'EUR', total: 50 }),
      expect.objectContaining({ currency: 'USD', total: 1500 }),
    ]);
  });

  it('can be run as of another day', async () => {
    // Twenty days on: 100 is 15 days late, 200 is 30, 300 is 65, 400 is 95 and the rest 140.
    const r = await list.receivablesAgeing(org, { asOf: new Date(now + 20 * DAY).toISOString() });
    const a = r.rows.find((x) => x.accountName === 'Acme')!;
    expect(a).toMatchObject({ current: 0, d1_30: 300, d31_60: 0, d61_90: 300, d90_plus: 900, total: 1500 });
    await expect(list.receivablesAgeing(org, { asOf: 'later' })).rejects.toThrow(/not a valid date/);
  });

  it('adds one total in the base currency with the rate dates used, leaving out currencies with no rate (AUT-327)', async () => {
    await BillingInvoice.deleteMany({ poNumber: '=HYPERLINK("http://x")' });
    const without = await list.receivablesAgeing(org);
    expect(without.baseTotal).toMatchObject({ currency: 'USD', total: 1500, missing: ['EUR'], rateDates: {} });
    await CurrencyExchangeRate.create({ taskflowOrganizationId: org, currencyCode: 'EUR', rate: 1.1, baseCurrencyCode: 'USD', rateToUsd: 1.1, effectiveFrom: new Date('2026-01-01') });
    const r = await list.receivablesAgeing(org);
    expect(r.baseTotal).toMatchObject({ currency: 'USD', total: 1555, d1_30: 255, missing: [], rateDates: { EUR: '2026-01-01' } });
    // Per-currency rows stay.
    expect(r.totals).toHaveLength(2);
    await CurrencyExchangeRate.deleteMany({ taskflowOrganizationId: org });
  });
});
