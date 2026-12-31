/**
 * AUT-199: goods are received line by line (partial deliveries, rejected items), and only goods make assets.
 * AUT-198: bills made from a PO are checked against it (status, vendor, tax, what was ordered or received).
 * AUT-200: vendor records can be edited, deactivated and approved, carry tax, bank, terms, contacts and documents,
 * and show a 360 with POs, bills, spend, on-time delivery and rejection rate.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { Readable } from 'stream';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { procurementRoutes } from './procurement.routes';
import { accountsRoutes } from '../accounts/accounts.routes';
import { errorHandler } from '../../middleware/errorHandler';
import { Role } from '../roles/role.model';
import { User } from '../auth/user.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { createToken } from '../apiTokens/apiToken.service';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { PurchaseOrder } from './models/purchaseOrder.model';
import { Asset } from '../assets/models/asset.model';
import { AssetLicense } from '../assets/models/assetLicense.model';
import { VendorBankAccount, VendorBill } from '../ledger/ledger.models';
import { AuditLog } from '../auditLogs/auditLog.model';
import { flushAuditLogs } from '../auditLogs/logAudit';

const files = new Map<string, { body: Buffer; type: string }>();
jest.mock('../../services/storage', () => {
  const driver = {
    put: async (key: string, body: Buffer, type: string) => void files.set(key, { body, type }),
    get: async (key: string) => (files.has(key) ? { stream: Readable.from([files.get(key)!.body]), ranged: false } : null),
  };
  return {
    getStorage: () => driver,
    locateStoredObject: async (key: string) => (files.has(key) ? { driver, stat: { size: files.get(key)!.body.length, contentType: files.get(key)!.type } } : null),
    readStoredObject: async (key: string) => driver.get(key),
    removeStoredObject: async (key: string) => void files.delete(key),
  };
});
jest.mock('../../services/email.service', () => new Proxy({}, { get: (_t, name) => (name === '__esModule' ? true : name === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const P = TASK_FLOW_PERMISSIONS.TASKFLOW.PROCUREMENT;
const B = TASK_FLOW_PERMISSIONS.TASKFLOW.ACCOUNTS.BILL;

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let orgId = '';
let vendorId = '';
let otherVendorId = '';
const ids: Record<string, string> = {};
const tokens: Record<string, string> = {};

async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens[who]}` },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { success?: boolean; message?: string; data?: any } };
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/api/procurement', procurementRoutes);
  app.use('/api/accounts', accountsRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

/** alma manages procurement and enters bills; farah approves POs, bills and vendors; vic manages vendors only. */
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  files.clear();
  const [manager, approver, vendorClerk] = await Role.create([
    { name: 'Buyer', permissions: [P.DASHBOARD.READ, P.VENDOR.LIST, P.VENDOR.MANAGE, P.PO.LIST, P.PO.CREATE, P.PO.MANAGE, P.SETTINGS.MANAGE, B.LIST, B.MANAGE] },
    { name: 'Approver', permissions: [P.VENDOR.LIST, P.VENDOR.APPROVE, P.PO.LIST, P.PO.APPROVE, B.LIST, B.APPROVE] },
    { name: 'Vendor clerk', permissions: [P.VENDOR.LIST, P.VENDOR.MANAGE, P.VENDOR.APPROVE] },
  ]);
  const org = await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() });
  orgId = String(org._id);
  for (const [name, roleId] of Object.entries({ alma: manager._id, farah: approver._id, vic: vendorClerk._id })) {
    const u = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false, roleId });
    await OrganizationMember.create({ organization: org._id, user: u._id, role: 'org_member', status: 'active' });
    ids[name] = String(u._id);
    tokens[name] = (await createToken(ids[name], orgId, { name: 't' })).token;
  }
  vendorId = String((await CrmAccount.create({ taskflowOrganizationId: org._id, name: 'Acme Hardware', type: 'vendor' }))._id);
  otherVendorId = String((await CrmAccount.create({ taskflowOrganizationId: org._id, name: 'Other Co', type: 'vendor' }))._id);
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongo?.stop();
});

/** A PO taken to `to` (approved or ordered) through the normal flow. */
async function po(lines: unknown[], extra: Record<string, unknown> = {}, to: 'draft' | 'approved' | 'ordered' = 'ordered') {
  const r = await call('alma', 'POST', '/procurement/pos', { title: 'Order', vendorAccountId: vendorId, category: 'hardware', lines, ...extra });
  expect(r.status).toBe(201);
  const id = r.body.data._id as string;
  if (to === 'draft') return id;
  expect((await call('alma', 'PATCH', `/procurement/pos/${id}/status`, { status: 'pending_approval' })).status).toBe(200);
  expect((await call('farah', 'PATCH', `/procurement/pos/${id}/status`, { status: 'approved' })).status).toBe(200);
  if (to === 'ordered') expect((await call('alma', 'PATCH', `/procurement/pos/${id}/status`, { status: 'ordered' })).status).toBe(200);
  return id;
}

describe('receiving goods line by line (AUT-199)', () => {
  it('records partial deliveries and rejected items, and makes assets only for what was accepted', async () => {
    const id = await po([
      { description: 'Dell laptop', quantity: 3, unitPrice: 1000 },
      { description: 'Laptop setup', quantity: 1, unitPrice: 50, provision: 'none' },
    ]);
    // Rejected items need a reason; nothing past what was ordered; whole units for assets.
    expect((await call('alma', 'POST', `/procurement/pos/${id}/receipts`, { lines: [{ lineIndex: 0, receivedQty: 1, rejectedQty: 1 }] })).status).toBe(400);
    expect((await call('alma', 'POST', `/procurement/pos/${id}/receipts`, { lines: [{ lineIndex: 0, receivedQty: 4 }] })).status).toBe(400);
    expect((await call('alma', 'POST', `/procurement/pos/${id}/receipts`, { lines: [{ lineIndex: 0, receivedQty: 1.5 }] })).status).toBe(400);
    expect((await call('alma', 'POST', `/procurement/pos/${id}/receipts`, { lines: [{ lineIndex: 7, receivedQty: 1 }] })).status).toBe(400);
    expect((await call('farah', 'POST', `/procurement/pos/${id}/receipts`, { lines: [{ lineIndex: 0, receivedQty: 1 }] })).status).toBe(403);
    // Receiving in part is done by a receipt, not a status change.
    expect((await call('alma', 'PATCH', `/procurement/pos/${id}/status`, { status: 'partially_received' })).status).toBe(400);

    const first = await call('alma', 'POST', `/procurement/pos/${id}/receipts`, {
      date: '2026-12-20',
      deliveryNote: 'DN-881',
      lines: [{ lineIndex: 0, receivedQty: 2, rejectedQty: 1, rejectReason: 'Cracked screen' }],
    });
    expect(first.status).toBe(201);
    expect(first.body.data.status).toBe('partially_received');
    expect(first.body.data.provisioned).toEqual({ assetsCreated: 2, licensesCreated: 0 });
    expect(first.body.data.lines[0]).toMatchObject({ receivedQty: 2, rejectedQty: 1 });
    expect(first.body.data.receipts[0]).toMatchObject({ deliveryNote: 'DN-881', assetsCreated: 2, lines: [{ lineIndex: 0, receivedQty: 2, rejectedQty: 1, rejectReason: 'Cracked screen' }] });
    const assets = await Asset.find({ purchaseOrderId: id }).lean();
    expect(assets).toHaveLength(2);
    expect(assets.every((a) => a.category === 'laptop' && a.purchaseOrderLine === 0)).toBe(true);
    expect(assets[0].purchaseDate?.toISOString().slice(0, 10)).toBe('2026-12-20');
    expect(assets.map((a) => a.name).sort()).toEqual(['Dell laptop #1', 'Dell laptop #2']);

    // "Mark received" takes in what is still outstanding: the third laptop and the setup service (no asset).
    const rest = await call('alma', 'PATCH', `/procurement/pos/${id}/status`, { status: 'received' });
    expect(rest.status).toBe(200);
    expect(rest.body.data.status).toBe('received');
    expect(rest.body.data.provisioned.assetsCreated).toBe(1);
    expect(await Asset.countDocuments({ purchaseOrderId: id })).toBe(3);
    expect((await Asset.findOne({ purchaseOrderId: id, name: 'Dell laptop #3' }).lean())).toBeTruthy();
    expect((await call('alma', 'POST', `/procurement/pos/${id}/receipts`, { lines: [{ lineIndex: 0, receivedQty: 1 }] })).status).toBe(400);
    await flushAuditLogs();
    expect(await AuditLog.countDocuments({ action: 'procurement.po.received', resourceId: id })).toBe(2);
  });

  it('never makes assets for services, and refuses asset lines on a services PO', async () => {
    expect((await call('alma', 'POST', '/procurement/pos', { title: 'X', vendorAccountId: vendorId, category: 'services', lines: [{ description: 'Kit', quantity: 1, unitPrice: 5, provision: 'asset' }] })).status).toBe(400);
    const id = await po([{ description: 'Consulting hours', quantity: 10, unitPrice: 100 }], { category: 'services' });
    const r = await call('alma', 'PATCH', `/procurement/pos/${id}/status`, { status: 'received' });
    expect(r.status).toBe(200);
    expect(r.body.data.provisioned).toEqual({ assetsCreated: 0, licensesCreated: 0 });
    expect(await Asset.countDocuments()).toBe(0);
  });

  it('adds seats to the same licence when software arrives in parts', async () => {
    const id = await po([{ description: 'Figma seats', quantity: 5, unitPrice: 12 }], { category: 'software' });
    expect((await call('alma', 'POST', `/procurement/pos/${id}/receipts`, { lines: [{ lineIndex: 0, receivedQty: 2 }] })).body.data.provisioned.licensesCreated).toBe(1);
    expect((await call('alma', 'POST', `/procurement/pos/${id}/receipts`, { lines: [{ lineIndex: 0, receivedQty: 3 }] })).body.data.status).toBe('received');
    const lic = await AssetLicense.find({ purchaseOrderId: id }).lean();
    expect(lic).toHaveLength(1);
    expect(lic[0].seatsTotal).toBe(5);
  });
});

describe('bills checked against their purchase order (AUT-198)', () => {
  const bill = (body: Record<string, unknown>) => call('alma', 'POST', '/accounts/books/bills', body);

  it('bills only approved or later POs, for the PO vendor and currency, with the PO tax, and not twice', async () => {
    const draft = await po([{ description: 'Laptop', quantity: 2, unitPrice: 500 }], { taxRate: 18, currency: 'INR' }, 'draft');
    expect((await bill({ purchaseOrderId: draft })).status).toBe(400);
    const id = await po([{ description: 'Laptop', quantity: 2, unitPrice: 500 }], { taxRate: 18, currency: 'INR' }, 'approved');
    expect((await bill({ purchaseOrderId: id, vendorAccountId: otherVendorId })).status).toBe(400);
    expect((await bill({ purchaseOrderId: id, currency: 'USD' })).status).toBe(400);

    const first = await bill({ purchaseOrderId: id });
    expect(first.status).toBe(200);
    expect(first.body.data).toMatchObject({ subtotal: 1000, taxTotal: 180, total: 1180, currency: 'INR', vendorAccountId: vendorId });
    expect(first.body.data.lines[0]).toMatchObject({ taxRate: 18, purchaseOrderLine: 0, quantity: 2 });
    // Everything is billed: a second bill from the PO has nothing to copy, and a typed one is over.
    expect((await bill({ purchaseOrderId: id })).status).toBe(400);
    const over = await bill({ purchaseOrderId: id, lines: [{ description: 'Laptop', quantity: 1, unitPrice: 500 }] });
    expect(over.status).toBe(409);
    expect(over.body.message).toMatch(/Laptop: 3 billed, 2 ordered/);
    // A typed line without tax gets the PO tax.
    await VendorBill.updateOne({ _id: first.body.data._id }, { $set: { status: 'void' } });
    const typed = await bill({ purchaseOrderId: id, lines: [{ description: 'Laptop', quantity: 1, unitPrice: 500 }] });
    expect(typed.status).toBe(200);
    expect(typed.body.data.total).toBe(590);

    // The PO list shows what is billed and what is left.
    const list = (await call('alma', 'GET', '/procurement/pos')).body.data.find((p: { _id: string }) => p._id === id);
    expect(list.billing).toMatchObject({ bills: 1, billedTotal: 590, remainingTotal: 590, lines: [{ billedQty: 1, remainingQty: 1 }] });
  });

  it('matches to what was received with a tolerance, and holds bills over it for an approver to accept', async () => {
    expect((await call('alma', 'PUT', '/procurement/settings', { billMatchBasis: 'received', billTolerancePercent: 10, billOverAction: 'approval' })).status).toBe(200);
    const id = await po([{ description: 'Chair', quantity: 10, unitPrice: 100 }]);
    await call('alma', 'POST', `/procurement/pos/${id}/receipts`, { lines: [{ lineIndex: 0, receivedQty: 4 }] });

    // Nothing to copy beyond the 4 received.
    const copied = await bill({ purchaseOrderId: id });
    expect(copied.body.data.lines[0].quantity).toBe(4);
    await VendorBill.deleteMany({});

    // Within 10 %: fine. Past it: saved, with the difference listed.
    const fine = await bill({ purchaseOrderId: id, lines: [{ description: 'Chair', quantity: 4, unitPrice: 109 }] });
    expect(fine.status).toBe(200);
    expect(fine.body.data.matchExceptions).toBeUndefined();
    await VendorBill.deleteMany({});
    const held = await bill({ purchaseOrderId: id, lines: [{ description: 'Chair', quantity: 6, unitPrice: 100 }] });
    expect(held.status).toBe(200);
    expect(held.body.data.matchExceptions.join()).toMatch(/Chair: 6 billed, 4 received/);
    const billId = held.body.data._id;
    const refused = await call('farah', 'PATCH', `/accounts/books/bills/${billId}`, { status: 'approved' });
    expect(refused.status).toBe(409);
    const ok = await call('farah', 'PATCH', `/accounts/books/bills/${billId}`, { status: 'approved', acceptMatchExceptions: true });
    expect(ok.status).toBe(200);
    expect((await VendorBill.findById(billId).lean())?.matchAcceptedBy?.toString()).toBe(ids.farah);

    // Blocking instead: the same bill is refused.
    await call('alma', 'PUT', '/procurement/settings', { billOverAction: 'block' });
    expect((await bill({ purchaseOrderId: id, lines: [{ description: 'Chair', quantity: 1, unitPrice: 100 }] })).status).toBe(409);
  });

  it('with a bill approval chain, checks the PO again at approval: holds for acceptance, blocks when set to (AUT-329)', async () => {
    const approvals = await import('../approvals/approvals.service');
    await approvals.savePolicy(orgId, 'bill', { enabled: true, steps: [{ name: 'Finance', kind: 'users', userIds: [ids.farah] }] }, { userId: ids.alma });
    await call('alma', 'PUT', '/procurement/settings', { billMatchBasis: 'ordered', billOverAction: 'approval' });
    const id = await po([{ description: 'Monitor', quantity: 2, unitPrice: 200 }]);
    // Two bills for the whole PO, both sent for approval: each was within the PO when it was made, together they're over.
    const first = (await bill({ purchaseOrderId: id })).body.data;
    expect((await call('alma', 'PATCH', `/accounts/books/bills/${first._id}`, { status: 'pending_approval' })).status).toBe(200);
    await VendorBill.updateOne({ _id: first._id }, { $set: { status: 'void' } });
    const second = (await bill({ purchaseOrderId: id })).body.data;
    expect((await call('alma', 'PATCH', `/accounts/books/bills/${second._id}`, { status: 'pending_approval' })).status).toBe(200);
    await VendorBill.updateOne({ _id: first._id }, { $set: { status: 'pending_approval' } });

    // The approver is asked to accept the differences; through Approvals, without accepting on the bill, it is refused.
    const refused = await call('farah', 'PATCH', `/accounts/books/bills/${second._id}`, { status: 'approved' });
    expect(refused.status).toBe(409);
    expect(refused.body.message).toMatch(/Monitor: 4 billed, 2 ordered/);
    await expect(approvals.decideForRecord(orgId, 'bill', second._id, { userId: ids.farah, permissions: [B.APPROVE] } as never, 'approve')).rejects.toMatchObject({ statusCode: 409 });
    expect((await VendorBill.findById(second._id).lean())?.status).toBe('pending_approval');
    // Accepting on the bill approves it, and records who accepted.
    const ok = await call('farah', 'PATCH', `/accounts/books/bills/${second._id}`, { status: 'approved', acceptMatchExceptions: true });
    expect(ok.status).toBe(200);
    const saved = (await VendorBill.findById(second._id).lean())!;
    expect(saved.status).toBe('approved');
    expect(String(saved.matchAcceptedBy)).toBe(ids.farah);
    expect(saved.matchExceptions?.join()).toMatch(/Monitor: 4 billed, 2 ordered/);

    // Set to block: the chain refuses the approval even with acceptance.
    await call('alma', 'PUT', '/procurement/settings', { billOverAction: 'block' });
    await VendorBill.updateOne({ _id: first._id }, { $set: { status: 'void' } });
    await VendorBill.updateOne({ _id: second._id }, { $set: { status: 'pending_approval' } });
    await VendorBill.updateOne({ _id: first._id }, { $set: { status: 'approved' } });
    expect((await call('farah', 'PATCH', `/accounts/books/bills/${second._id}`, { status: 'approved', acceptMatchExceptions: true })).status).toBe(409);
  });

  it('checks changed lines on a draft bill against the PO again', async () => {
    const id = await po([{ description: 'Desk', quantity: 2, unitPrice: 300 }]);
    const b = (await bill({ purchaseOrderId: id, lines: [{ description: 'Desk', quantity: 1, unitPrice: 300 }] })).body.data;
    expect((await call('alma', 'PATCH', `/accounts/books/bills/${b._id}`, { lines: [{ description: 'Desk', quantity: 3, unitPrice: 300 }] })).status).toBe(409);
    expect((await call('alma', 'PATCH', `/accounts/books/bills/${b._id}`, { lines: [{ description: 'Desk', quantity: 2, unitPrice: 300 }] })).status).toBe(200);
  });
});

describe('vendor records (AUT-200)', () => {
  it('edits a vendor, its tax registrations, contacts and payment terms, which set the bill due date', async () => {
    expect((await call('alma', 'PATCH', `/procurement/vendors/${vendorId}`, { taxRegistrations: [{ kind: 'gstin', number: 'bad' }] })).status).toBe(400);
    expect((await call('alma', 'PATCH', `/procurement/vendors/${vendorId}`, { contacts: [{ name: 'A', email: 'nope' }] })).status).toBe(400);
    const r = await call('alma', 'PATCH', `/procurement/vendors/${vendorId}`, {
      name: 'Acme Hardware Pvt Ltd',
      paymentTermsDays: 45,
      taxRegistrations: [{ kind: 'gstin', number: '32abcde1234f1z5', country: 'India' }],
      contacts: [{ name: 'Ravi', email: 'Ravi@Acme.example', phone: '+91 90000 00000', role: 'Accounts', primary: true }],
    });
    expect(r.status).toBe(200);
    expect(r.body.data.account.name).toBe('Acme Hardware Pvt Ltd');
    expect(r.body.data.profile).toMatchObject({ paymentTermsDays: 45, taxRegistrations: [{ kind: 'gstin', number: '32ABCDE1234F1Z5' }], contacts: [{ email: 'ravi@acme.example', primary: true }] });
    expect((await call('farah', 'PATCH', `/procurement/vendors/${vendorId}`, { name: 'x' })).status).toBe(403);
    const b = await call('alma', 'POST', '/accounts/books/bills', { vendorAccountId: vendorId, billDate: '2026-12-01', lines: [{ description: 'Repair', unitPrice: 100 }] });
    expect(new Date(b.body.data.dueDate).toISOString().slice(0, 10)).toBe('2027-01-15');
  });

  it('deactivates a vendor with a reason; no new POs or bills go to it until reactivated', async () => {
    const open = await po([{ description: 'Mouse', quantity: 1, unitPrice: 10 }], {}, 'draft');
    expect((await call('alma', 'POST', `/procurement/vendors/${vendorId}/deactivate`, {})).status).toBe(400);
    expect((await call('alma', 'POST', `/procurement/vendors/${vendorId}/deactivate`, { reason: 'Stopped trading' })).body.data.profile.active).toBe(false);
    expect((await call('alma', 'POST', '/procurement/pos', { title: 'X', vendorAccountId: vendorId, lines: [{ description: 'Y', unitPrice: 1 }] })).status).toBe(400);
    expect((await call('alma', 'PATCH', `/procurement/pos/${open}/status`, { status: 'pending_approval' })).status).toBe(400);
    expect((await call('alma', 'POST', '/accounts/books/bills', { vendorAccountId: vendorId, lines: [{ description: 'Y', unitPrice: 1 }] })).status).toBe(400);
    expect((await call('alma', 'GET', '/procurement/vendors')).body.data.find((v: { _id: string }) => v._id === vendorId).vendor.active).toBe(false);
    expect((await call('alma', 'POST', `/procurement/vendors/${vendorId}/reactivate`, {})).status).toBe(200);
    expect((await call('alma', 'PATCH', `/procurement/pos/${open}/status`, { status: 'pending_approval' })).status).toBe(200);
  });

  it('with vendor approval on, a vendor made in CRM or an account changed to vendor waits for approval too (AUT-330)', async () => {
    const accounts = await import('../crm/accounts/accounts.service');
    // Off: CRM vendors are usable at once, as before.
    const early = await accounts.createAccount(orgId, { name: 'Early Vendor', type: 'vendor' }, ids.vic);
    expect((await call('alma', 'POST', '/procurement/pos', { title: 'X', vendorAccountId: String(early._id), lines: [{ description: 'Y', unitPrice: 1 }] })).status).toBe(201);

    await call('alma', 'PUT', '/procurement/settings', { requireVendorApproval: true });
    const made = await accounts.createAccount(orgId, { name: 'CRM Vendor', type: 'vendor' }, ids.vic);
    const mid = String(made._id);
    expect((await call('alma', 'POST', '/procurement/pos', { title: 'X', vendorAccountId: mid, lines: [{ description: 'Y', unitPrice: 1 }] })).status).toBe(400);
    expect((await call('alma', 'POST', '/accounts/books/bills', { vendorAccountId: mid, lines: [{ description: 'Y', unitPrice: 1 }] })).status).toBe(400);
    // Whoever made it can't approve it; someone else can.
    expect((await call('vic', 'POST', `/procurement/vendors/${mid}/decision`, { decision: 'approve' })).status).toBe(403);
    expect((await call('farah', 'POST', `/procurement/vendors/${mid}/decision`, { decision: 'approve' })).body.data.profile.approvalStatus).toBe('approved');
    expect((await call('alma', 'POST', '/procurement/pos', { title: 'X', vendorAccountId: mid, lines: [{ description: 'Y', unitPrice: 1 }] })).status).toBe(201);

    // A client changed to vendor.
    const client = await accounts.createAccount(orgId, { name: 'Was A Client', type: 'client' }, ids.vic);
    const cid = String(client._id);
    await accounts.updateAccount(cid, orgId, { type: 'vendor' }, ids.vic);
    expect((await call('alma', 'POST', '/procurement/pos', { title: 'X', vendorAccountId: cid, lines: [{ description: 'Y', unitPrice: 1 }] })).status).toBe(400);
    // Editing it again as a vendor doesn't start another approval.
    await accounts.updateAccount(cid, orgId, { type: 'vendor', notes: 'x' }, ids.vic);
    expect((await call('farah', 'POST', `/procurement/vendors/${cid}/decision`, { decision: 'approve' })).body.data.profile.approvalStatus).toBe('approved');
    await accounts.updateAccount(cid, orgId, { notes: 'still a vendor', type: 'vendor' }, ids.vic);
    expect((await call('alma', 'POST', '/procurement/pos', { title: 'X', vendorAccountId: cid, lines: [{ description: 'Y', unitPrice: 1 }] })).status).toBe(201);
  });

  it('with vendor approval on, a new vendor waits for someone else to approve it before POs go to it', async () => {
    await call('alma', 'PUT', '/procurement/settings', { requireVendorApproval: true });
    const created = await call('vic', 'POST', '/procurement/vendors', { name: 'New Supplier', paymentTermsDays: 15 });
    expect(created.status).toBe(201);
    expect(created.body.data.vendor.approvalStatus).toBe('pending_approval');
    const nid = created.body.data._id;
    expect((await call('alma', 'POST', '/procurement/pos', { title: 'X', vendorAccountId: nid, lines: [{ description: 'Y', unitPrice: 1 }] })).status).toBe(400);
    // Whoever sent it can't approve it, and a reject needs a reason.
    expect((await call('vic', 'POST', `/procurement/vendors/${nid}/decision`, { decision: 'approve' })).status).toBe(403);
    expect((await call('alma', 'POST', `/procurement/vendors/${nid}/decision`, { decision: 'approve' })).status).toBe(403);
    expect((await call('farah', 'POST', `/procurement/vendors/${nid}/decision`, { decision: 'reject' })).status).toBe(400);
    expect((await call('farah', 'POST', `/procurement/vendors/${nid}/decision`, { decision: 'approve' })).body.data.profile.approvalStatus).toBe('approved');
    expect((await call('alma', 'POST', '/procurement/pos', { title: 'X', vendorAccountId: nid, lines: [{ description: 'Y', unitPrice: 1 }] })).status).toBe(201);

    // A new bank account is stored encrypted, shown masked, and sends the vendor back for approval.
    expect((await call('vic', 'POST', `/procurement/vendors/${nid}/bank-accounts`, { accountName: 'New Supplier', accountNumber: '12', routingType: 'ifsc', routingCode: 'HDFC0001234' })).status).toBe(400);
    expect((await call('vic', 'POST', `/procurement/vendors/${nid}/bank-accounts`, { accountName: 'New Supplier', accountNumber: '50100123456789', routingType: 'ifsc', routingCode: 'BAD' })).status).toBe(400);
    const bank = await call('vic', 'POST', `/procurement/vendors/${nid}/bank-accounts`, { accountName: 'New Supplier', bankName: 'HDFC', accountNumber: '50100123456789', routingType: 'ifsc', routingCode: 'hdfc0001234' });
    expect(bank.status).toBe(201);
    expect(bank.body.data.profile.bankAccounts[0]).toMatchObject({ accountNumber: '•••• 6789', routingCode: 'HDFC0001234', primary: true });
    expect(JSON.stringify(bank.body.data)).not.toContain('50100123456789');
    // The same record payment runs pay into (AUT-166), encrypted.
    const stored = await VendorBankAccount.findOne({ vendorAccountId: nid }).lean();
    expect(stored?.last4).toBe('6789');
    expect(stored?.accountNumberEnc).not.toContain('50100123456789');
    expect(bank.body.data.profile.approvalStatus).toBe('pending_approval');
    const bankId = bank.body.data.profile.bankAccounts[0]._id;
    expect((await call('farah', 'GET', `/procurement/vendors/${nid}/bank-accounts/${bankId}/reveal`)).status).toBe(403);
    expect((await call('vic', 'GET', `/procurement/vendors/${nid}/bank-accounts/${bankId}/reveal`)).body.data.accountNumber).toBe('50100123456789');
    await flushAuditLogs();
    expect(await AuditLog.countDocuments({ action: 'procurement.vendor.bank_revealed', resourceId: nid })).toBe(1);
  });

  it('keeps vendor documents and serves them only to people who can see vendors', async () => {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(Buffer.from('%PDF-1.4\n% nda\n%%EOF'))], { type: 'application/pdf' }), 'nda.pdf');
    form.append('kind', 'nda');
    form.append('expiresOn', '2027-12-31');
    const up = await fetch(`${base}/api/procurement/vendors/${vendorId}/documents`, { method: 'POST', headers: { Authorization: `Bearer ${tokens.alma}` }, body: form });
    expect(up.status).toBe(201);
    const doc = ((await up.json()) as { data: { profile: { documents: Array<{ _id: string; kind: string; title: string }> } } }).data.profile.documents[0];
    expect(doc).toMatchObject({ kind: 'nda', title: 'nda.pdf' });
    const file = await fetch(`${base}/api/procurement/vendors/${vendorId}/documents/${doc._id}/file`, { headers: { Authorization: `Bearer ${tokens.farah}` } });
    expect(file.status).toBe(200);
    expect(await file.text()).toContain('%PDF');
    expect((await call('alma', 'DELETE', `/procurement/vendors/${vendorId}/documents/${doc._id}`)).body.data.profile.documents).toHaveLength(0);
  });

  it('shows a vendor 360 with POs, bills, spend, on-time delivery and rejection rate', async () => {
    const onTime = await po([{ description: 'Cable', quantity: 10, unitPrice: 5 }], { expectedDate: '2026-12-20' });
    await call('alma', 'POST', `/procurement/pos/${onTime}/receipts`, { date: '2026-12-19', lines: [{ lineIndex: 0, receivedQty: 9, rejectedQty: 1, rejectReason: 'Frayed' }] });
    await call('alma', 'POST', `/procurement/pos/${onTime}/receipts`, { date: '2026-12-20', lines: [{ lineIndex: 0, receivedQty: 1 }] });
    const late = await po([{ description: 'Hub', quantity: 1, unitPrice: 40 }], { expectedDate: '2026-12-10' });
    await call('alma', 'POST', `/procurement/pos/${late}/receipts`, { date: '2026-12-15', lines: [{ lineIndex: 0, receivedQty: 1 }] });
    await call('alma', 'POST', '/accounts/books/bills', { purchaseOrderId: onTime });
    const v = await call('farah', 'GET', `/procurement/vendors/${vendorId}`);
    expect(v.status).toBe(200);
    expect(v.body.data.stats).toMatchObject({ purchaseOrders: 2, bills: 1, deliveriesDue: 2, onTimeDeliveryRate: 50, unitsAccepted: 11, unitsRejected: 1, rejectionRate: 8.33 });
    expect(v.body.data.stats.spendByCurrency[v.body.data.bills[0].currency]).toMatchObject({ billed: 50 });
    expect(v.body.data.purchaseOrders).toHaveLength(2);
  });
});

describe('after rejected items (AUT-331)', () => {
  it('closes a PO short, returns rejected items and credits the PO bill from the return', async () => {
    const id = await po([{ description: 'Mouse', quantity: 10, unitPrice: 20, provision: 'none' }], { taxRate: 10 });
    expect((await call('alma', 'POST', `/procurement/pos/${id}/close-short`, { reason: 'x' })).status).toBe(400);
    await call('alma', 'POST', `/procurement/pos/${id}/receipts`, { lines: [{ lineIndex: 0, receivedQty: 8, rejectedQty: 2, rejectReason: 'Broken' }] });
    // A bill for what came in, approved.
    const bill = await call('alma', 'POST', '/accounts/books/bills', { purchaseOrderId: id, lines: [{ description: 'Mouse', quantity: 8, unitPrice: 20, purchaseOrderLine: 0 }] });
    expect(bill.status).toBe(200);
    expect(bill.body.data.total).toBe(176);
    await VendorBill.updateOne({ _id: bill.body.data._id }, { $set: { status: 'approved' } });

    // Return: only what was rejected, with a reason.
    expect((await call('alma', 'POST', `/procurement/pos/${id}/returns`, { lines: [{ lineIndex: 0, qty: 3 }], reason: 'Broken' })).status).toBe(400);
    expect((await call('alma', 'POST', `/procurement/pos/${id}/returns`, { lines: [{ lineIndex: 0, qty: 2 }] })).status).toBe(400);
    const ret = await call('alma', 'POST', `/procurement/pos/${id}/returns`, { lines: [{ lineIndex: 0, qty: 2 }], reason: 'Broken on arrival', reference: 'RMA-77' });
    expect(ret.status).toBe(201);
    expect(ret.body.data).toMatchObject({ number: 'RTV-00001', amount: 44 });
    expect((await call('alma', 'POST', `/procurement/pos/${id}/returns`, { lines: [{ lineIndex: 0, qty: 1 }], reason: 'again' })).status).toBe(400);

    // The credit goes on the PO's bill; a second credit for the same return is refused.
    expect((await call('farah', 'POST', `/procurement/pos/${id}/returns/${ret.body.data._id}/credit`)).status).toBe(403);
    const credit = await call('alma', 'POST', `/procurement/pos/${id}/returns/${ret.body.data._id}/credit`);
    expect(credit.status).toBe(201);
    expect(credit.body.data).toMatchObject({ amount: 44, applied: [{ amount: 44 }], leftOpen: 0 });
    expect((await VendorBill.findById(bill.body.data._id).lean())!.amountCredited).toBe(44);
    expect((await call('alma', 'POST', `/procurement/pos/${id}/returns/${ret.body.data._id}/credit`)).status).toBe(409);

    // Closed short at 8: received, the 2 cancelled, and nothing more can be billed from it.
    const closed = await call('alma', 'POST', `/procurement/pos/${id}/close-short`, { reason: 'Vendor won\u2019t replace them' });
    expect(closed.status).toBe(200);
    expect(closed.body.data).toMatchObject({ status: 'received', closedShort: { reason: 'Vendor won\u2019t replace them' } });
    expect(closed.body.data.lines[0]).toMatchObject({ receivedQty: 8, cancelledQty: 2, returnedQty: 2 });
    expect((await call('alma', 'POST', `/procurement/pos/${id}/close-short`, { reason: 'again' })).status).toBe(400);
  });
});

describe('vendor documents that expire (AUT-332)', () => {
  const upload = async (kind: string, expiresOn: string) => {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(Buffer.from('%PDF-1.4\n% doc\n%%EOF'))], { type: 'application/pdf' }), `${kind}.pdf`);
    form.append('kind', kind);
    form.append('expiresOn', expiresOn);
    const up = await fetch(`${base}/api/procurement/vendors/${vendorId}/documents`, { method: 'POST', headers: { Authorization: `Bearer ${tokens.alma}` }, body: form });
    expect(up.status).toBe(201);
  };
  const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

  it('flags expired documents, reminds vendor managers once per step, and holds POs back while required ones lapse', async () => {
    const { remindVendorDocuments } = await import('./vendorDocumentReminders');
    const { notifyUser } = await import('../notifications/notificationDispatch.service');
    await upload('insurance', day(-2));
    await upload('nda', day(5));
    const list = await call('alma', 'GET', '/procurement/vendors');
    expect(list.body.data.find((v: any) => String(v._id) === vendorId).vendor.expiredDocuments).toEqual(['insurance']);
    const page = await call('alma', 'GET', `/procurement/vendors/${vendorId}`);
    expect(JSON.stringify(page.body.data)).toContain('"expiredDocuments":["insurance"]');

    (notifyUser as jest.Mock).mockClear();
    expect(await remindVendorDocuments()).toBe(2);
    const sentTo = (notifyUser as jest.Mock).mock.calls.map((c) => c[0]);
    expect(sentTo.every((n) => n.eventKey === 'vendor_document_expiring')).toBe(true);
    expect(new Set(sentTo.map((n) => n.userId))).toEqual(new Set([ids.alma, ids.vic]));
    expect(sentTo.map((n) => n.body).join()).toMatch(/Insurance \(insurance.pdf\) expired on/);
    expect(await remindVendorDocuments()).toBe(0);

    // Required insurance has lapsed: no new PO to this vendor until a current one is uploaded.
    expect((await call('alma', 'PUT', '/procurement/settings', { requiredVendorDocuments: ['insurance', 'nope'] })).status).toBe(400);
    expect((await call('alma', 'PUT', '/procurement/settings', { requiredVendorDocuments: ['insurance'] })).status).toBe(200);
    const blocked = await call('alma', 'POST', '/procurement/pos', { title: 'Order', vendorAccountId: vendorId, category: 'hardware', lines: [{ description: 'Mouse', quantity: 1, unitPrice: 10 }] });
    expect(blocked.status).toBe(400);
    expect(blocked.body.message).toMatch(/insurance expired on/);
    await upload('insurance', day(300));
    const ok = await call('alma', 'POST', '/procurement/pos', { title: 'Order', vendorAccountId: vendorId, category: 'hardware', lines: [{ description: 'Mouse', quantity: 1, unitPrice: 10 }] });
    expect(ok.status).toBe(201);
  });
});

describe('vendor quote files (AUT-334)', () => {
  it('keeps the vendor quote file, serves it from the request and the PO, and removes it with the quote', async () => {
    const { PurchaseRequest } = await import('./models/purchaseRequest.model');
    const pr = await PurchaseRequest.create({ taskflowOrganizationId: orgId, number: 'PR-0001', requestedBy: ids.alma, item: 'Laptop', reason: 'New hire', quantity: 1, currency: 'USD', estimatedCost: 1000, status: 'submitted', history: [{ status: 'submitted', at: new Date() }] });
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(Buffer.from('%PDF-1.4\n% quote\n%%EOF'))], { type: 'application/pdf' }), 'acme-quote.pdf');
    form.append('vendorAccountId', vendorId);
    form.append('amount', '950');
    form.append('reference', 'Q-77');
    const up = await fetch(`${base}/api/procurement/requests/${pr._id}/quotes`, { method: 'POST', headers: { Authorization: `Bearer ${tokens.alma}` }, body: form });
    expect(up.status).toBe(200);
    const quote = ((await up.json()) as { data: { quotes: Array<{ _id: string; file?: Record<string, unknown> }> } }).data.quotes[0];
    expect(quote.file).toMatchObject({ originalName: 'acme-quote.pdf' });
    expect(quote.file!.key).toBeUndefined();
    expect(files.size).toBe(1);
    const got = await fetch(`${base}/api/procurement/requests/${pr._id}/quotes/${quote._id}/file`, { headers: { Authorization: `Bearer ${tokens.alma}` } });
    expect(got.status).toBe(200);
    expect(await got.text()).toContain('% quote');

    // The PO raised from the request links to the chosen quote's file.
    expect((await call('alma', 'POST', `/procurement/requests/${pr._id}/choose`, { quoteId: quote._id, reason: 'Cheapest' })).status).toBe(200);
    const made = await call('alma', 'POST', `/procurement/requests/${pr._id}/convert`, {});
    expect(made.status).toBe(201);
    const poId = made.body.data.purchaseOrderId?._id ?? made.body.data.purchaseOrderId;
    const fromPo = await fetch(`${base}/api/procurement/pos/${poId}/quote-file`, { headers: { Authorization: `Bearer ${tokens.alma}` } });
    expect(fromPo.status).toBe(200);

    // A second quote, removed: its file goes too.
    const form2 = new FormData();
    form2.append('file', new Blob([new Uint8Array(Buffer.from('%PDF-1.4\n% q2\n%%EOF'))], { type: 'application/pdf' }), 'q2.pdf');
    form2.append('vendorAccountId', otherVendorId);
    form2.append('amount', '990');
    const pr2 = await PurchaseRequest.create({ taskflowOrganizationId: orgId, number: 'PR-0002', requestedBy: ids.alma, item: 'Desk', reason: 'Office', quantity: 1, currency: 'USD', estimatedCost: 100, status: 'submitted', history: [{ status: 'submitted', at: new Date() }] });
    const up2 = await fetch(`${base}/api/procurement/requests/${pr2._id}/quotes`, { method: 'POST', headers: { Authorization: `Bearer ${tokens.alma}` }, body: form2 });
    const q2 = ((await up2.json()) as { data: { quotes: Array<{ _id: string }> } }).data.quotes[0];
    const before = files.size;
    expect((await call('alma', 'DELETE', `/procurement/requests/${pr2._id}/quotes/${q2._id}`)).status).toBe(200);
    expect(files.size).toBe(before - 1);
  });
});

