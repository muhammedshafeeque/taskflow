/**
 * AUT-117: finance capture. A receipt photo becomes a checked expense claim and a vendor bill a checked bill, with a
 * confidence on every field, categories, vendor and PO matched, and duplicates flagged; bank lines get explained match
 * suggestions that post correctly when accepted; and nothing reaches the ledger until a person confirms.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { Readable } from 'stream';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../../../config/env';
import { apiRoutes } from '../../../routes';
import { errorHandler } from '../../../middleware/errorHandler';
import { callModel } from '../../../services/ai.service';
import { TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';
import { createToken } from '../../apiTokens/apiToken.service';
import { flushAuditLogs } from '../../auditLogs/logAudit';
import { User } from '../../auth/user.model';
import { Organization } from '../../organizations/organization.model';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { Role } from '../../roles/role.model';
import { AiActivity } from '../../ai/layer/ai.models';
import { BillingInvoice } from '../../billing/models/billingInvoice.model';
import { CrmAccount } from '../../crm/models/crmAccount.model';
import { GuardContext } from '../../guard/guard.context';
import { guardDetectors } from '../../guard/guard.registry';
import { BankAccount, BankTransaction, JournalEntry, LedgerAccount, VendorBill } from '../../ledger/ledger.models';
import { applyStarterChart } from '../../ledger/ledger.service';
import { PurchaseOrder } from '../../procurement/models/purchaseOrder.model';
import { AccountExpense } from '../models/accountExpense.model';
import { score } from '../../ledger/bankMatch.service';

const files = new Map<string, { body: Buffer; type: string }>();
jest.mock('../../../services/storage', () => {
  const driver = {
    put: async (key: string, body: Buffer, type: string) => void files.set(key, { body, type }),
    get: async (key: string) => (files.has(key) ? { stream: Readable.from([files.get(key)!.body]), ranged: false } : null),
  };
  return {
    getStorage: () => driver,
    locateStoredObject: async (key: string) => (files.has(key) ? { driver, stat: { size: files.get(key)!.body.length, contentType: files.get(key)!.type } } : null),
    readStoredObject: async (key: string) => driver.get(key),
  };
});
jest.mock('../../../services/ai.service', () => ({ ...jest.requireActual('../../../services/ai.service'), callModel: jest.fn() }));
jest.mock('../../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const T = TASK_FLOW_PERMISSIONS.TASKFLOW;
const A = T.ACCOUNTS;

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let orgId = '';
let orgOid: mongoose.Types.ObjectId;
const id: Record<string, string> = {};
const token: Record<string, string> = {};
let sent: Array<{ user: string; files?: Array<{ mediaType: string }> }> = [];
let aiReply: () => unknown = () => ({});

async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token[who]}` }, body: body !== undefined ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}
async function upload(who: string, path: string, bytes: Buffer, name: string, type: string) {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(bytes)], { type }), name);
  const res = await fetch(`${base}/api${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token[who]}` }, body: form });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}

/** A real PNG and PDF header, so the upload's content check passes; the bytes after make each file different. */
const png = (seed: string) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(56), Buffer.from(seed)]);
const pdf = (seed: string) => Buffer.from(`%PDF-1.4\n% ${seed}\n%%EOF`);
const f = (value: unknown, confidence = 0.95) => ({ value, confidence });

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/api', apiRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  Object.assign(env, { isClaudeEnabled: true, claudeApiKey: 'k' });
  (callModel as jest.Mock).mockImplementation(async (_cfg, r: { user: string; files?: Array<{ mediaType: string }> }) => {
    sent.push(r);
    return { text: JSON.stringify(aiReply()), model: 'm', refused: false, usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 } };
  });
});
afterAll(async () => {
  await flushAuditLogs();
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongo?.stop();
});

/** emma claims expenses; fran runs payables and banking; gus banks but may not touch invoices. */
beforeEach(async () => {
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  files.clear();
  sent = [];
  const [staff, finance, banker] = await Role.create([
    { name: 'Staff', permissions: [T.SELF.EXPENSE.CLAIM, T.AI.USE] },
    { name: 'Finance', permissions: [A.BILL.LIST, A.BILL.MANAGE, A.BILL.PAY, A.BANK.READ, A.BANK.MANAGE, T.BILLING.INVOICE.MANAGE, T.AI.USE] },
    { name: 'Banker', permissions: [A.BANK.READ, A.BANK.MANAGE] },
  ]);
  const org = await Organization.create({ name: 'Northwind Studio', slug: 'northwind', createdBy: new mongoose.Types.ObjectId() });
  orgId = String(org._id);
  orgOid = org._id as mongoose.Types.ObjectId;
  for (const [name, role] of Object.entries({ emma: staff, fran: finance, gus: banker })) {
    const u = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false, roleId: role._id });
    await OrganizationMember.create({ organization: org._id, user: u._id, role: 'org_member', status: 'active' });
    id[name] = String(u._id);
    token[name] = (await createToken(id[name], orgId, { name: 't' })).token;
  }
  await applyStarterChart(orgId);
});

const RECEIPT = { isReceipt: true, merchant: f('Blue Cab Co'), date: f('2026-12-10'), amount: f('1,180.00'), currency: f('INR'), tax: f(180, 0.6), description: f('Taxi to airport'), category: f('travel', 0.9), projectId: f(null, 0) };

describe('finance capture (AUT-117)', () => {
  it('reads a receipt into a claim with confidence, saves only when sent, and flags the same receipt again', async () => {
    aiReply = () => RECEIPT;
    const r = await upload('emma', '/me/hr/expenses/read', png('taxi'), 'taxi.png', 'image/png');
    expect(r.status).toBe(200);
    const d = r.body.data;
    expect(d.fields.amount).toMatchObject({ value: 1180, low: false });
    expect(d.fields.merchant.value).toBe('Blue Cab Co');
    expect(d.fields.tax).toMatchObject({ value: 180, low: true }); // read with 0.6: highlighted
    expect(d.fields.category.value).toBe('travel');
    expect(d.duplicates).toEqual([]);
    // The photo itself went to the model.
    expect(sent[0].files?.[0].mediaType).toBe('image/png');
    // Reading changes nothing in the books.
    expect(await AccountExpense.countDocuments()).toBe(0);
    expect(await JournalEntry.countDocuments()).toBe(0);

    const claim = await call('emma', 'POST', '/me/hr/expenses', { captureId: d.captureId, description: 'Taxi to airport', category: 'travel', amount: 1180, currency: 'INR', expenseDate: '2026-12-10', receiptUrls: [d.file.url] });
    expect(claim.status).toBe(200);
    const saved = await AccountExpense.findOne().lean();
    expect(saved?.receiptHashes).toHaveLength(1);
    expect(await JournalEntry.countDocuments()).toBe(0); // a claim is not posted until approved
    expect((await AiActivity.findOne({ feature: 'finance_capture' }).lean())?.outcome).toBe('accepted');

    // The same photo again: flagged.
    const again = await upload('emma', '/me/hr/expenses/read', png('taxi'), 'taxi-again.png', 'image/png');
    expect(again.body.data.duplicates.map((x: { why: string }) => x.why)).toEqual(['Same receipt']);
    // A different photo, same amount and day: flagged too.
    const alike = await upload('emma', '/me/hr/expenses/read', png('taxi-2'), 'taxi-2.png', 'image/png');
    expect(alike.body.data.duplicates.map((x: { why: string }) => x.why)).toEqual(['Same amount on the same day']);
  });

  it('keeps what the model made up out of the draft, and refuses what is not a receipt', async () => {
    aiReply = () => ({ ...RECEIPT, currency: f('XYZ'), category: f('yachts'), date: f('10/12/2026') });
    const d = (await upload('emma', '/me/hr/expenses/read', png('odd'), 'odd.png', 'image/png')).body.data;
    expect(d.fields.currency).toMatchObject({ value: null, low: true });
    expect(d.fields.category).toMatchObject({ value: null, low: true });
    expect(d.fields.date).toMatchObject({ value: null, low: true });
    aiReply = () => ({ isReceipt: false });
    expect((await upload('emma', '/me/hr/expenses/read', png('cat'), 'cat.png', 'image/png')).status).toBe(422);
    // Only photos and PDFs.
    expect((await upload('emma', '/me/hr/expenses/read', Buffer.from('a,b\n1,2'), 'x.csv', 'text/csv')).status).toBe(400);
  });

  it('reads a vendor bill: vendor and purchase order matched, totals checked, duplicates found by the guard', async () => {
    const vendor = await CrmAccount.create({ taskflowOrganizationId: orgOid, name: 'Globex Corporation', type: 'vendor' });
    await CrmAccount.create({ taskflowOrganizationId: orgOid, name: 'Globe Travels', type: 'client' });
    const po = await PurchaseOrder.create({ taskflowOrganizationId: orgOid, poNumber: 'PO-0042', title: 'Laptops', vendorAccountId: vendor._id, category: 'hardware', status: 'ordered', currency: 'INR', lines: [{ description: 'Laptop', quantity: 2, unitPrice: 500, amount: 1000 }], subtotal: 1000, taxTotal: 180, total: 1180 });
    const BILL = {
      isBill: true, vendor: f('GLOBEX CORP.'), vendorBillRef: f('GX/2026/118'), billDate: f('2026-12-01'), dueDate: f('2026-12-31'), currency: f('INR'), poNumber: f('po 0042'),
      subtotal: f(1000), taxTotal: f(180), total: f(1180),
      lines: [{ description: 'Laptop', quantity: 2, unitPrice: 500, taxRate: 18, confidence: 0.9 }],
    };
    aiReply = () => BILL;
    const r = await upload('fran', '/accounts/books/bills/read', pdf('gx-118'), 'gx-118.pdf', 'application/pdf');
    expect(r.status).toBe(200);
    const d = r.body.data;
    expect(sent[0].files?.[0].mediaType).toBe('application/pdf');
    expect(d.fields.vendor.value).toEqual({ id: String(vendor._id), name: 'Globex Corporation' });
    expect(d.fields.purchaseOrder.value).toMatchObject({ id: String(po._id), poNumber: 'PO-0042' });
    expect(d.fields.total).toMatchObject({ value: 1180, low: false });
    expect(d.fields.lines).toEqual([expect.objectContaining({ quantity: 2, unitPrice: 500, taxRate: 18, low: false })]);
    expect(await VendorBill.countDocuments()).toBe(0);

    const saved = await call('fran', 'POST', '/accounts/books/bills', { captureId: d.captureId, vendorAccountId: vendor._id, purchaseOrderId: po._id, vendorBillRef: 'GX/2026/118', billDate: '2026-12-01', currency: 'INR', lines: d.fields.lines, total: 1180 });
    expect(saved.status).toBe(200);
    expect(saved.body.data.total).toBe(1180);
    expect((await VendorBill.findOne().lean())?.attachmentHashes).toHaveLength(1);
    expect(await JournalEntry.countDocuments()).toBe(0); // a draft bill posts only once approved

    // Lines that don't add up: the total and every line are highlighted.
    aiReply = () => ({ ...BILL, lines: [{ description: 'Laptop', quantity: 2, unitPrice: 450, taxRate: 18, confidence: 0.95 }] });
    const off = (await upload('fran', '/accounts/books/bills/read', pdf('gx-118'), 'again.pdf', 'application/pdf')).body.data;
    expect(off.fields.total.low).toBe(true);
    expect(off.fields.total.note).toContain('1062');
    expect(off.fields.lines[0].low).toBe(true);
    // Same file, and same vendor and number: flagged before it is saved twice.
    expect(off.duplicates[0]).toMatchObject({ why: 'Same file', vendorBillRef: 'GX/2026/118' });

    // Saved anyway: the control guard raises it, naming both bills.
    await call('fran', 'POST', '/accounts/books/bills', { vendorAccountId: vendor._id, vendorBillRef: 'gx/2026/118 ', billDate: '2026-12-02', currency: 'INR', lines: d.fields.lines });
    const detector = (await guardDetectors()).find((x) => x.key === 'bill_duplicate')!;
    const found = await detector.collect(new GuardContext(orgId, orgOid, new Date(), 30, []), (k) => detector.params.find((p) => p.key === k)!.default);
    expect(found).toHaveLength(1);
    expect(found[0].summary).toMatch(/BILL-00002 looks like BILL-00001/);
  });

  it('suggests explained matches for bank lines and posts them to that bank on the day only when accepted', async () => {
    const bankLedger = await LedgerAccount.create({ taskflowOrganizationId: orgOid, code: '1010', name: 'HDFC current', type: 'asset' });
    const bank = await BankAccount.create({ taskflowOrganizationId: orgOid, name: 'HDFC', currency: 'INR', ledgerAccountId: bankLedger._id });
    const acme = await CrmAccount.create({ taskflowOrganizationId: orgOid, name: 'Acme Retail', type: 'client' });
    const globex = await CrmAccount.create({ taskflowOrganizationId: orgOid, name: 'Globex Corporation', type: 'vendor' });
    const inv = await BillingInvoice.create({ taskflowOrganizationId: orgOid, accountId: acme._id, number: 'INV-0012', issueDate: new Date('2026-11-20'), dueDate: new Date('2026-12-05'), status: 'sent', currency: 'INR', lines: [{ description: 'Design', quantity: 1, unitPrice: 1000, taxRate: 18, amount: 1000 }], subtotal: 1000, taxTotal: 180, total: 1180 });
    const bill = await VendorBill.create({ taskflowOrganizationId: orgOid, number: 'BILL-00007', vendorBillRef: 'GX-55', vendorAccountId: globex._id, billDate: new Date('2026-11-25'), dueDate: new Date('2026-12-10'), currency: 'INR', lines: [{ description: 'Laptop', quantity: 1, unitPrice: 500, taxRate: 0, amount: 500 }], subtotal: 500, taxTotal: 0, total: 500, status: 'approved' });
    const csv = 'Date,Description,Amount,Reference\n2026-12-04,NEFT ACME RETAIL INV-0012,1180,UTR1\n2026-12-06,To GLOBEX CORPORATION,-500,UTR2\n2026-12-07,Interest credit,12.5,UTR3';
    expect((await call('fran', 'POST', `/accounts/books/banks/${bank._id}/import`, { csv })).status).toBe(200);
    const journalsBefore = await JournalEntry.countDocuments();

    const s = await call('fran', 'GET', `/accounts/books/banks/${bank._id}/suggestions`);
    expect(s.status).toBe(200);
    const byDesc = (t: string) => s.body.data.find((x: { description: string }) => x.description.includes(t));
    const forInvoice = byDesc('ACME').suggestions[0];
    expect(forInvoice).toMatchObject({ kind: 'invoice', id: String(inv._id), level: 'high' });
    expect(forInvoice.reasons).toEqual(expect.arrayContaining(['Same amount', 'Reference INV-0012 is on the bank line', 'Acme Retail is named on the bank line']));
    const forBill = byDesc('GLOBEX').suggestions[0];
    expect(forBill).toMatchObject({ kind: 'bill', id: String(bill._id) });
    // AUT-314: the link opens the bills page with this bill in view, not a page that doesn't exist.
    expect(forBill.link).toBe(`/accounts/bills?bill=${bill._id}`);
    expect(forInvoice.link).toBe(`/billing/invoices/${inv._id}`);
    expect(forBill.reasons).toContain('Globex Corporation is named on the bank line');
    expect(byDesc('Interest').suggestions).toEqual([]);
    // Suggesting posts nothing.
    expect(await JournalEntry.countDocuments()).toBe(journalsBefore);

    // gus may bank but not record invoice payments: that one is refused and nothing changes.
    const items = [
      { transactionId: byDesc('ACME').id, kind: 'invoice', id: String(inv._id) },
      { transactionId: byDesc('GLOBEX').id, kind: 'bill', id: String(bill._id) },
    ];
    const denied = await call('gus', 'POST', '/accounts/books/bank-transactions/accept', { items });
    expect(denied.body.data.accepted).toBe(0);
    expect((await BillingInvoice.findById(inv._id).lean())?.amountPaid ?? 0).toBe(0);

    const accepted = await call('fran', 'POST', '/accounts/books/bank-transactions/accept', { items });
    expect(accepted.body.data).toMatchObject({ accepted: 2 });
    expect((await BillingInvoice.findById(inv._id).lean())?.status).toBe('paid');
    expect((await VendorBill.findById(bill._id).lean())?.status).toBe('paid');
    for (const [desc, side] of [['ACME', 'debit'], ['GLOBEX', 'credit']] as const) {
      const txn = await BankTransaction.findById(byDesc(desc).id).lean();
      expect(txn?.reconciledBy && String(txn.reconciledBy)).toBe(id.fran);
      const entry = await JournalEntry.findById(txn?.matchedEntryId).lean();
      // Posted to this bank's own ledger account, dated on the bank line.
      const onBank = entry!.lines.find((l) => String(l.accountId) === String(bankLedger._id));
      expect(onBank?.[side]).toBe(desc === 'ACME' ? 1180 : 500);
      expect(entry!.date.toISOString().slice(0, 10)).toBe(txn!.date.toISOString().slice(0, 10));
    }
    // Accepting again does nothing twice.
    const twice = await call('fran', 'POST', '/accounts/books/bank-transactions/accept', { items: items.slice(0, 1) });
    expect(twice.body.data.results[0]).toMatchObject({ ok: false, message: 'This bank line is already reconciled' });
    expect((await BillingInvoice.findById(inv._id).lean())?.amountPaid).toBe(1180);
  });

  it('scores a bank line on amount, reference, name and date, and says why', () => {
    const line = { amount: 1180, date: new Date('2026-12-04'), text: 'NEFT ACME RETAIL inv 0012' };
    expect(score(line, { amount: 1180, refs: ['INV-0012'], name: 'Acme Retail', date: new Date('2026-12-03'), exact: true })).toEqual({ confidence: 100, reasons: ['Same amount', 'Reference INV-0012 is on the bank line', 'Acme Retail is named on the bank line', 'Within two days'] });
    expect(score(line, { amount: 1180, refs: ['INV-0099'], name: 'Initech', exact: true }).confidence).toBe(50);
  });
});
