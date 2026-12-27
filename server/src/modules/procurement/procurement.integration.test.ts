import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { procurementRoutes } from './procurement.routes';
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
import { VendorBill } from '../ledger/ledger.models';
import { AuditLog } from '../auditLogs/auditLog.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { CoreCompanySettings } from '../core/models/coreCompanySettings.model';

jest.setTimeout(120_000);

const P = TASK_FLOW_PERMISSIONS.TASKFLOW.PROCUREMENT;

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let vendorId = '';
let orgId = '';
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
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  const [creatorRole, approverRole, managerRole] = await Role.create([
    { name: 'PO Creator', permissions: [P.PO.LIST, P.PO.CREATE, P.VENDOR.LIST] },
    { name: 'PO Approver', permissions: [P.PO.LIST, P.PO.APPROVE, P.VENDOR.LIST] },
    { name: 'PO Manager', permissions: [P.DASHBOARD.READ, P.VENDOR.LIST, P.VENDOR.MANAGE, P.PO.LIST, P.PO.CREATE, P.PO.APPROVE, P.PO.MANAGE, P.SETTINGS.READ, P.SETTINGS.MANAGE] },
  ]);
  const org = await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() });
  orgId = String(org._id);
  const specs = {
    abel: { roleId: creatorRole._id },
    alma: { roleId: managerRole._id },
    farah: { roleId: approverRole._id },
    boss: { role: 'admin' as const },
  };
  for (const [name, extra] of Object.entries(specs)) {
    const u = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false, ...extra });
    await OrganizationMember.create({ organization: org._id, user: u._id, role: 'org_member', status: 'active' });
    ids[name] = String(u._id);
    tokens[name] = (await createToken(ids[name], String(org._id), { name: 't' })).token;
  }
  const vendor = await CrmAccount.create({ taskflowOrganizationId: org._id, name: 'Acme Hardware', type: 'vendor' });
  vendorId = String(vendor._id);
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongo?.stop();
});

async function makePo(who: string, unitPrice: number, extra: Record<string, unknown> = {}) {
  return call(who, 'POST', '/procurement/pos', {
    title: 'Laptops',
    vendorAccountId: vendorId,
    category: 'hardware',
    lines: [{ description: 'Laptop', quantity: 1, unitPrice }],
    ...extra,
  });
}

describe('procurement PO workflow, self-approval & amount limits (AUT-25)', () => {
  it('blocks invalid status transitions and skipping approval', async () => {
    expect((await makePo('alma', 500, { status: 'approved' })).status).toBe(400);
    expect((await makePo('alma', 500, { status: 'ordered' })).status).toBe(400);

    const created = await makePo('abel', 500);
    expect(created.status).toBe(201);
    const poId = created.body.data._id;

    // Cannot skip pending_approval
    expect((await call('alma', 'PATCH', `/procurement/pos/${poId}/status`, { status: 'approved' })).status).toBe(400);
    expect((await call('alma', 'PATCH', `/procurement/pos/${poId}/status`, { status: 'ordered' })).status).toBe(400);
    expect((await call('alma', 'PATCH', `/procurement/pos/${poId}/status`, { status: 'received' })).status).toBe(400);

    // Creator submits draft -> pending_approval, but cannot approve or order
    expect((await call('abel', 'PATCH', `/procurement/pos/${poId}/status`, { status: 'pending_approval' })).status).toBe(200);
    expect((await call('abel', 'PATCH', `/procurement/pos/${poId}/status`, { status: 'approved' })).status).toBe(403);

    // Approver approves, manager orders and receives
    expect((await call('farah', 'PATCH', `/procurement/pos/${poId}/status`, { status: 'approved' })).status).toBe(200);
    // Cannot edit once approved or skip ordered -> received
    expect((await call('alma', 'PATCH', `/procurement/pos/${poId}`, { title: 'Edited' })).status).toBe(400);
    expect((await call('alma', 'PATCH', `/procurement/pos/${poId}/status`, { status: 'received' })).status).toBe(400);
    expect((await call('alma', 'PATCH', `/procurement/pos/${poId}/status`, { status: 'ordered' })).status).toBe(200);
    const recv = await call('alma', 'PATCH', `/procurement/pos/${poId}/status`, { status: 'received' });
    expect(recv.status).toBe(200);
    expect(recv.body.data.provisioned.assetsCreated).toBe(1);
    // Terminal state
    expect((await call('alma', 'PATCH', `/procurement/pos/${poId}/status`, { status: 'cancelled' })).status).toBe(400);
  });

  it('prevents the creator from approving their own purchase order even with manage/admin rights', async () => {
    const created = await makePo('boss', 500, { status: 'pending_approval' });
    expect(created.status).toBe(201);
    const poId = created.body.data._id;

    const selfApprove = await call('boss', 'PATCH', `/procurement/pos/${poId}/status`, { status: 'approved' });
    expect(selfApprove.status).toBe(403);
    expect(selfApprove.body.message).toMatch(/creator/i);

    const otherApprove = await call('alma', 'PATCH', `/procurement/pos/${poId}/status`, { status: 'approved' });
    expect(otherApprove.status).toBe(200);
    expect(otherApprove.body.data.status).toBe('approved');
  });

  it('enforces configurable amount limits, two-step approval, and maxOrderAmount', async () => {
    const cfg = await call('alma', 'PUT', '/procurement/settings', {
      singleApproverLimit: 1000,
      maxOrderAmount: 10000,
      secondApproverIds: [ids.farah],
      approverLimits: [{ userId: ids.alma, maxAmount: 1000 }],
    });
    expect(cfg.status).toBe(200);
    expect(cfg.body.data.singleApproverLimit).toBe(1000);

    // Exceeding maxOrderAmount cannot even be submitted
    const huge = await makePo('abel', 15000);
    expect(huge.status).toBe(201);
    expect((await call('abel', 'PATCH', `/procurement/pos/${huge.body.data._id}/status`, { status: 'pending_approval' })).status).toBe(400);

    // Under singleApproverLimit: 1 approval completes
    const small = await makePo('abel', 800, { status: 'pending_approval' });
    const smallApprove = await call('alma', 'PATCH', `/procurement/pos/${small.body.data._id}/status`, { status: 'approved' });
    expect(smallApprove.status).toBe(200);
    expect(smallApprove.body.data.status).toBe('approved');
    expect(smallApprove.body.data.awaitingSecondApproval).toBe(false);

    // Above singleApproverLimit: requires 2 distinct approvers, and 2nd must be Farah
    const big = await makePo('abel', 5000, { status: 'pending_approval' });
    const bigId = big.body.data._id;

    const first = await call('alma', 'PATCH', `/procurement/pos/${bigId}/status`, { status: 'approved' });
    expect(first.status).toBe(200);
    expect(first.body.data.status).toBe('pending_approval');
    expect(first.body.data.awaitingSecondApproval).toBe(true);
    expect(first.body.data.firstApprovedBy._id).toBe(ids.alma);

    // Same approver cannot provide 2nd approval
    expect((await call('alma', 'PATCH', `/procurement/pos/${bigId}/status`, { status: 'approved' })).status).toBe(403);
    // Undesignated admin cannot provide 2nd approval when secondApproverIds is configured
    expect((await call('boss', 'PATCH', `/procurement/pos/${bigId}/status`, { status: 'approved' })).status).toBe(403);
    // Creator cannot provide 2nd approval
    expect((await call('abel', 'PATCH', `/procurement/pos/${bigId}/status`, { status: 'approved' })).status).toBe(403);

    // Designated second approver (Farah) completes approval
    const second = await call('farah', 'PATCH', `/procurement/pos/${bigId}/status`, { status: 'approved' });
    expect(second.status).toBe(200);
    expect(second.body.data.status).toBe('approved');
    expect(second.body.data.approvedBy._id).toBe(ids.farah);
  });
});

describe('PO, asset tag and bill numbers come from counters (AUT-196)', () => {
  it('keeps numbering after a PO is deleted, never reusing a number', async () => {
    const a = await makePo('alma', 10);
    const b = await makePo('alma', 10);
    const c = await makePo('alma', 10);
    expect([a.body.data.poNumber, b.body.data.poNumber, c.body.data.poNumber]).toEqual(['PO-0001', 'PO-0002', 'PO-0003']);
    expect((await call('alma', 'DELETE', `/procurement/pos/${b.body.data._id}`)).status).toBe(200);
    const d = await makePo('alma', 10);
    expect(d.status).toBe(201);
    expect(d.body.data.poNumber).toBe('PO-0004');
    const e = await makePo('alma', 10);
    expect(e.body.data.poNumber).toBe('PO-0005');
  });

  it('gives POs created at the same moment different numbers', async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => makePo('alma', 10)));
    expect(results.map((r) => r.status)).toEqual(Array(8).fill(201));
    const numbers = results.map((r) => r.body.data.poNumber as string);
    expect(new Set(numbers).size).toBe(8);
  });

  it('starts after numbers already in use, and steps past a number typed by hand', async () => {
    await PurchaseOrder.create({ taskflowOrganizationId: orgId, poNumber: 'PO-0041', title: 'Old', vendorAccountId: vendorId });
    expect((await makePo('alma', 10)).body.data.poNumber).toBe('PO-0042');
    expect((await makePo('alma', 10, { poNumber: 'PO-0043' })).status).toBe(201);
    expect((await makePo('alma', 10)).body.data.poNumber).toBe('PO-0044');
    // A number typed by hand that already exists is still refused.
    expect((await makePo('alma', 10, { poNumber: 'PO-0044' })).status).toBe(409);
  });

  it('uses the prefix and digits from procurement settings', async () => {
    const bad = await call('alma', 'PUT', '/procurement/settings', { poNumberPrefix: 'P O|' });
    expect(bad.status).toBe(400);
    expect((await call('alma', 'PUT', '/procurement/settings', { poNumberPadding: 12 })).status).toBe(400);
    const ok = await call('alma', 'PUT', '/procurement/settings', { poNumberPrefix: 'PUR/26-', poNumberPadding: 6 });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ poNumberPrefix: 'PUR/26-', poNumberPadding: 6 });
    expect((await makePo('alma', 10)).body.data.poNumber).toBe('PUR/26-000001');
    // Only people who manage settings can change numbering.
    expect((await call('abel', 'PUT', '/procurement/settings', { poNumberPrefix: 'X-' })).status).toBe(403);
  });

  it('starts new POs in the workspace base currency', async () => {
    expect((await makePo('alma', 10)).body.data.currency).toBe('USD');
    await CoreCompanySettings.create({ taskflowOrganizationId: orgId, companyName: 'Co', baseCurrencyCode: 'INR' });
    expect((await call('alma', 'GET', '/procurement/settings')).body.data.defaultCurrency).toBe('INR');
    expect((await makePo('alma', 10)).body.data.currency).toBe('INR');
    expect((await makePo('alma', 10, { currency: 'eur' })).body.data.currency).toBe('EUR');
  });

  it('gives received assets new tags after an asset was deleted', async () => {
    const [first] = await Asset.create([
      { taskflowOrganizationId: orgId, assetTag: 'AST-0001', name: 'One' },
      { taskflowOrganizationId: orgId, assetTag: 'AST-0002', name: 'Two' },
    ]);
    await Asset.deleteOne({ _id: first._id });
    const po = await makePo('abel', 100, { status: 'pending_approval', lines: [{ description: 'Mouse', quantity: 3, unitPrice: 100 }] });
    const id = po.body.data._id;
    expect((await call('farah', 'PATCH', `/procurement/pos/${id}/status`, { status: 'approved' })).status).toBe(200);
    expect((await call('alma', 'PATCH', `/procurement/pos/${id}/status`, { status: 'ordered' })).status).toBe(200);
    const recv = await call('alma', 'PATCH', `/procurement/pos/${id}/status`, { status: 'received' });
    expect(recv.status).toBe(200);
    expect(recv.body.data.provisioned.assetsCreated).toBe(3);
    const tags = (await Asset.find({ taskflowOrganizationId: orgId, purchaseOrderId: id }).lean()).map((a) => a.assetTag).sort();
    expect(tags).toEqual(['AST-0003', 'AST-0004', 'AST-0005']);
  });
});

describe('only fresh draft POs can be deleted; the rest are cancelled with a reason (AUT-197)', () => {
  async function toStatus(id: string, ...steps: Array<[string, string]>) {
    for (const [who, status] of steps) {
      const r = await call(who, 'PATCH', `/procurement/pos/${id}/status`, { status });
      expect(r.status).toBe(200);
    }
  }

  it('deletes a draft that was never submitted, and audits it', async () => {
    const po = await makePo('alma', 10);
    const del = await call('alma', 'DELETE', `/procurement/pos/${po.body.data._id}`);
    expect(del.status).toBe(200);
    await flushAuditLogs();
    const log = await AuditLog.findOne({ action: 'procurement.po.deleted', resourceId: po.body.data._id }).lean();
    expect(log?.meta).toMatchObject({ poNumber: po.body.data.poNumber });
  });

  it('refuses to delete approved, ordered, received, cancelled and once-submitted POs', async () => {
    const approved = (await makePo('abel', 10, { status: 'pending_approval' })).body.data._id;
    await toStatus(approved, ['farah', 'approved']);
    const ordered = (await makePo('abel', 10, { status: 'pending_approval' })).body.data._id;
    await toStatus(ordered, ['farah', 'approved'], ['alma', 'ordered']);
    const received = (await makePo('abel', 10, { status: 'pending_approval' })).body.data._id;
    await toStatus(received, ['farah', 'approved'], ['alma', 'ordered'], ['alma', 'received']);
    const sentBack = (await makePo('abel', 10)).body.data._id;
    await toStatus(sentBack, ['abel', 'pending_approval'], ['farah', 'draft']);
    const cancelled = (await makePo('abel', 10)).body.data._id;
    await toStatus(cancelled, ['abel', 'cancelled']);
    // A draft submitted before this change (no submittedAt) still counts if it was ever approved.
    const legacy = (await makePo('abel', 10)).body.data._id;
    await PurchaseOrder.updateOne({ _id: legacy }, { $set: { firstApprovedAt: new Date() } });

    for (const id of [approved, ordered, received, sentBack, cancelled, legacy]) {
      const r = await call('alma', 'DELETE', `/procurement/pos/${id}`);
      expect(r.status).toBe(400);
      expect(r.body.message).toMatch(/cancel/i);
    }
    expect(await PurchaseOrder.countDocuments({ taskflowOrganizationId: orgId })).toBe(6);
    // The received PO's asset still points to a real PO.
    const asset = await Asset.findOne({ purchaseOrderId: received }).lean();
    expect(asset).toBeTruthy();
    expect(await PurchaseOrder.exists({ _id: asset!.purchaseOrderId })).toBeTruthy();
  });

  it('needs a reason to cancel an approved or ordered PO, records who and why, and audits it', async () => {
    const id = (await makePo('abel', 10, { status: 'pending_approval' })).body.data._id;
    await toStatus(id, ['farah', 'approved'], ['alma', 'ordered']);
    const noReason = await call('alma', 'PATCH', `/procurement/pos/${id}/status`, { status: 'cancelled' });
    expect(noReason.status).toBe(400);
    expect(noReason.body.message).toMatch(/reason/i);
    const ok = await call('alma', 'PATCH', `/procurement/pos/${id}/status`, { status: 'cancelled', reason: 'Vendor out of stock' });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ status: 'cancelled', cancelReason: 'Vendor out of stock' });
    expect(String(ok.body.data.cancelledBy)).toBe(ids.alma);
    await flushAuditLogs();
    const log = await AuditLog.findOne({ action: 'procurement.po.cancelled', resourceId: id }).lean();
    expect(log?.meta).toMatchObject({ from: 'ordered', reason: 'Vendor out of stock' });
  });

  it("won't cancel or delete a PO that bills still point to", async () => {
    const id = (await makePo('abel', 10, { status: 'pending_approval' })).body.data._id;
    await toStatus(id, ['farah', 'approved'], ['alma', 'ordered']);
    await VendorBill.create({
      taskflowOrganizationId: orgId,
      number: 'BILL-00001',
      vendorAccountId: vendorId,
      purchaseOrderId: id,
      billDate: new Date(),
      dueDate: new Date(),
      lines: [],
      createdBy: ids.alma,
    });
    const r = await call('alma', 'PATCH', `/procurement/pos/${id}/status`, { status: 'cancelled', reason: 'Changed mind' });
    expect(r.status).toBe(409);
    expect(r.body.message).toMatch(/1 vendor bill/);
    // Once the bill is void the PO can be cancelled.
    await VendorBill.updateOne({ purchaseOrderId: id }, { $set: { status: 'void' } });
    expect((await call('alma', 'PATCH', `/procurement/pos/${id}/status`, { status: 'cancelled', reason: 'Changed mind' })).status).toBe(200);
  });
});
