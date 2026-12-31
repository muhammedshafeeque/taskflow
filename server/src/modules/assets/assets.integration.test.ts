/**
 * AUT-202: what an asset or licence points at must be in the same workspace, and the list never shows outsiders.
 * AUT-203: tags come from a counter with a prefix setting, and a PO receipt that fails part-way can be finished.
 * AUT-204: licence seats are given and taken back per person; used seats are counted, never typed.
 * AUT-205: check-out, check-in, transfer, repair, retire and dispose keep a history; only fresh mistakes are deleted.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { assetsRoutes } from './assets.routes';
import { procurementRoutes } from '../procurement/procurement.routes';
import { errorHandler } from '../../middleware/errorHandler';
import { Role } from '../roles/role.model';
import { User } from '../auth/user.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { createToken } from '../apiTokens/apiToken.service';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { Asset } from './models/asset.model';
import { AssetLicense } from './models/assetLicense.model';
import { PurchaseOrder } from '../procurement/models/purchaseOrder.model';
import { AuditLog } from '../auditLogs/auditLog.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { returnHoldings } from '../hrms/exitHoldings';

jest.mock('../../services/email.service', () => new Proxy({}, { get: (_t, name) => (name === '__esModule' ? true : name === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const A = TASK_FLOW_PERMISSIONS.TASKFLOW.ASSETS;
const P = TASK_FLOW_PERMISSIONS.TASKFLOW.PROCUREMENT;

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let orgId = '';
let otherOrgId = '';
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
  app.use('/api/assets', assetsRoutes);
  app.use('/api/procurement', procurementRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

/** ivy runs IT assets in Co; jo and dev work there; omar is in another workspace. */
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  const role = await Role.create({
    name: 'IT',
    permissions: [A.DASHBOARD.READ, A.INVENTORY.LIST, A.INVENTORY.MANAGE, A.LICENSE.LIST, A.LICENSE.MANAGE, P.PO.LIST, P.PO.CREATE, P.PO.MANAGE, P.PO.APPROVE, P.VENDOR.LIST, P.VENDOR.MANAGE],
  });
  const org = await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() });
  const other = await Organization.create({ name: 'Other', slug: 'other', createdBy: new mongoose.Types.ObjectId() });
  orgId = String(org._id);
  otherOrgId = String(other._id);
  for (const [name, orgOf] of [['ivy', org], ['jo', org], ['dev', org], ['omar', other]] as const) {
    const u = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false, roleId: role._id });
    await OrganizationMember.create({ organization: orgOf._id, user: u._id, role: 'org_member', status: 'active' });
    ids[name] = String(u._id);
    tokens[name] = (await createToken(ids[name], String(orgOf._id), { name: 't' })).token;
  }
  ids.vendor = String((await CrmAccount.create({ taskflowOrganizationId: org._id, name: 'Acme', type: 'vendor' }))._id);
  ids.otherVendor = String((await CrmAccount.create({ taskflowOrganizationId: other._id, name: 'Theirs', type: 'vendor' }))._id);
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  await flushAuditLogs();
  await mongoose.disconnect();
  await mongo?.stop();
});

const newAsset = async (extra: Record<string, unknown> = {}) => {
  const r = await call('ivy', 'POST', '/assets/assets', { name: 'MacBook', category: 'laptop', ...extra });
  expect(r.status).toBe(201);
  return r.body.data as { _id: string; assetTag: string };
};

describe('references stay in the workspace (AUT-202)', () => {
  it('refuses a person, account, vendor or PO from another workspace', async () => {
    const a = await newAsset();
    expect((await call('ivy', 'POST', `/assets/assets/${a._id}/check-out`, { userId: ids.omar })).status).toBe(400);
    expect((await call('ivy', 'PATCH', `/assets/assets/${a._id}`, { vendorAccountId: ids.otherVendor })).status).toBe(400);
    expect((await call('ivy', 'PATCH', `/assets/assets/${a._id}`, { accountId: ids.otherVendor })).status).toBe(400);
    const theirPo = await PurchaseOrder.create({ taskflowOrganizationId: otherOrgId, poNumber: 'PO-9', title: 'x', vendorAccountId: ids.otherVendor });
    expect((await call('ivy', 'PATCH', `/assets/assets/${a._id}`, { purchaseOrderId: String(theirPo._id) })).status).toBe(400);
    expect((await call('ivy', 'POST', '/assets/assets', { name: 'X', assignedUserId: ids.omar, status: 'assigned' })).status).toBe(400);
    expect((await call('ivy', 'POST', '/assets/licenses', { name: 'Figma', seatsTotal: 2, vendorAccountId: ids.otherVendor })).status).toBe(400);
    // A plain edit can't move the asset to someone either.
    expect((await call('ivy', 'PATCH', `/assets/assets/${a._id}`, { assignedUserId: ids.jo })).status).toBe(400);
    expect((await call('ivy', 'PATCH', `/assets/assets/${a._id}`, { vendorAccountId: ids.vendor })).status).toBe(200);
  });

  it('never shows the name or email of someone outside the workspace stored before the fix', async () => {
    const a = await newAsset();
    await Asset.updateOne({ _id: a._id }, { $set: { assignedUserId: ids.omar, status: 'assigned', vendorAccountId: ids.otherVendor } });
    const lic = await AssetLicense.create({ taskflowOrganizationId: orgId, name: 'Old', seatsTotal: 3, assignedUserIds: [ids.omar, ids.jo] });
    const list = await call('ivy', 'GET', '/assets/assets');
    expect(list.status).toBe(200);
    const row = list.body.data.find((r: { _id: string }) => r._id === a._id);
    expect(row.assignedUserId ?? null).toBeNull();
    expect(row.vendorAccountId ?? null).toBeNull();
    expect(JSON.stringify(list.body)).not.toContain('omar@example.com');
    const lics = await call('ivy', 'GET', '/assets/licenses');
    const l = lics.body.data.find((r: { _id: string }) => r._id === String(lic._id));
    expect(l.assignedUserIds.map((u: { name: string }) => u.name)).toEqual(['jo']);
    expect(JSON.stringify(lics.body)).not.toContain('omar@example.com');
  });
});

describe('asset tags and PO receipts (AUT-203)', () => {
  it('never reuses a tag after a delete, and follows the prefix setting', async () => {
    const one = await newAsset();
    const two = await newAsset();
    expect([one.assetTag, two.assetTag]).toEqual(['AST-0001', 'AST-0002']);
    expect((await call('ivy', 'DELETE', `/assets/assets/${one._id}`)).status).toBe(200);
    expect((await newAsset()).assetTag).toBe('AST-0003');
    expect((await call('ivy', 'PUT', '/assets/settings', { assetTagPrefix: 'IT-', assetTagPadding: 3 })).body.data).toEqual({ prefix: 'IT-', padding: 3 });
    expect((await newAsset()).assetTag).toBe('IT-001');
    expect((await call('ivy', 'PUT', '/assets/settings', { assetTagPrefix: 'bad prefix!' })).status).toBe(400);
  });

  it('finishes a receipt that stopped part-way without making anything twice', async () => {
    const created = await call('ivy', 'POST', '/procurement/pos', { title: 'Laptops', vendorAccountId: ids.vendor, category: 'hardware', lines: [{ description: 'Laptop', quantity: 3, unitPrice: 900 }] });
    const poId = created.body.data._id as string;
    for (const [who, status] of [['ivy', 'pending_approval'], ['jo', 'approved'], ['ivy', 'ordered']]) expect((await call(who, 'PATCH', `/procurement/pos/${poId}/status`, { status })).status).toBe(200);
    // The second asset fails to save, as a duplicate tag did before.
    const realCreate = Asset.create.bind(Asset);
    let calls = 0;
    const spy = jest.spyOn(Asset, 'create').mockImplementation(((doc: unknown) => {
      calls += 1;
      if (calls === 2) return Promise.reject(Object.assign(new Error('E11000 duplicate key'), { code: 11000 }));
      return realCreate(doc as never);
    }) as never);
    const r = await call('ivy', 'POST', `/procurement/pos/${poId}/receipts`, {});
    spy.mockRestore();
    expect(r.status).toBe(201);
    expect(r.body.data.provisionError).toBeTruthy();
    expect(await Asset.countDocuments({ purchaseOrderId: poId })).toBe(1);
    expect((await PurchaseOrder.findById(poId).lean())?.provisionError).toBeTruthy();

    const retry = await call('ivy', 'POST', `/procurement/pos/${poId}/provision`);
    expect(retry.status).toBe(200);
    expect(retry.body.data.provisioned.assetsCreated).toBe(2);
    expect(await Asset.countDocuments({ purchaseOrderId: poId })).toBe(3);
    // Running it again changes nothing.
    expect((await call('ivy', 'POST', `/procurement/pos/${poId}/provision`)).body.data.provisioned.assetsCreated).toBe(0);
    expect(await Asset.countDocuments({ purchaseOrderId: poId })).toBe(3);
    const po = await PurchaseOrder.findById(poId).lean();
    expect(po?.provisionError).toBeUndefined();
    expect(po?.provisionedAt).toBeTruthy();
    // Assets from a PO keep their record: they are retired, not deleted.
    const fromPo = await Asset.findOne({ purchaseOrderId: poId }).lean();
    expect((await call('ivy', 'DELETE', `/assets/assets/${fromPo!._id}`)).status).toBe(400);
  });
});

describe('licence seats (AUT-204)', () => {
  it('assigns and releases seats per person and counts what is used', async () => {
    const lic = (await call('ivy', 'POST', '/assets/licenses', { name: 'Figma', seatsTotal: 2, seatsUsed: 9 })).body.data;
    expect(lic.seatsUsed).toBe(0);
    expect((await call('ivy', 'PATCH', `/assets/licenses/${lic._id}`, { seatsUsed: 9 })).status).toBe(400);
    expect((await call('ivy', 'POST', `/assets/licenses/${lic._id}/seats`, { userId: ids.omar })).status).toBe(400);
    expect((await call('ivy', 'POST', `/assets/licenses/${lic._id}/seats`, { userId: ids.jo })).body.data.seatsUsed).toBe(1);
    expect((await call('ivy', 'POST', `/assets/licenses/${lic._id}/seats`, { userId: ids.jo })).status).toBe(400);
    expect((await call('ivy', 'POST', `/assets/licenses/${lic._id}/seats`, { userId: ids.dev })).body.data.seatsUsed).toBe(2);
    // No seat past the total, and the total can't drop under the people holding one.
    expect((await call('ivy', 'POST', `/assets/licenses/${lic._id}/seats`, { userId: ids.ivy })).status).toBe(409);
    expect((await call('ivy', 'PATCH', `/assets/licenses/${lic._id}`, { seatsTotal: 1 })).status).toBe(400);
    expect((await call('ivy', 'DELETE', `/assets/licenses/${lic._id}`)).status).toBe(400);

    const released = await call('ivy', 'DELETE', `/assets/licenses/${lic._id}/seats/${ids.dev}`);
    expect(released.body.data.seatsUsed).toBe(1);
    const stored = await AssetLicense.findById(lic._id).lean();
    expect(stored?.seatHistory.map((h) => [h.action, String(h.userId)])).toEqual([['assigned', ids.jo], ['assigned', ids.dev], ['released', ids.dev]]);
    // One seat path (AUT-336): seats[] is kept with the history, as Licence management reads it.
    expect(stored?.seats?.map((x) => [String(x.userId), x.source])).toEqual([[ids.jo, 'manual']]);
    const dash = await call('ivy', 'GET', '/assets/dashboard');
    expect([dash.body.data.seatsUsed, dash.body.data.seatsTotal]).toEqual([1, 2]);
  });

  it('frees the seat and records it when someone leaves (AUT-100)', async () => {
    const lic = (await call('ivy', 'POST', '/assets/licenses', { name: 'Slack', seatsTotal: 3, assignedUserIds: [ids.jo, ids.dev] })).body.data;
    expect(lic.seatsUsed).toBe(2);
    await returnHoldings(new mongoose.Types.ObjectId(orgId), new mongoose.Types.ObjectId(ids.jo), { assetIds: [], licenceIds: [new mongoose.Types.ObjectId(lic._id)] }, ids.ivy);
    const after = await AssetLicense.findById(lic._id).lean();
    expect([after?.seatsUsed, after?.assignedUserIds.map(String)]).toEqual([1, [ids.dev]]);
    expect(after?.seatHistory.at(-1)).toMatchObject({ action: 'released' });
  });
});

describe('check-out, check-in and history (AUT-205)', () => {
  it('keeps status and holder consistent and records every move', async () => {
    const a = await newAsset();
    // Status can't contradict who has it.
    expect((await call('ivy', 'PATCH', `/assets/assets/${a._id}`, { status: 'assigned' })).status).toBe(400);
    expect((await call('ivy', 'POST', '/assets/assets', { name: 'X', status: 'assigned' })).status).toBe(400);
    expect((await call('ivy', 'POST', `/assets/assets/${a._id}/check-in`, {})).status).toBe(400);

    expect((await call('ivy', 'POST', `/assets/assets/${a._id}/check-out`, { userId: ids.jo, condition: 'new' })).body.data.status).toBe('assigned');
    expect((await call('ivy', 'PATCH', `/assets/assets/${a._id}`, { status: 'in_stock' })).status).toBe(400);
    expect((await call('ivy', 'POST', `/assets/assets/${a._id}/retire`, {})).status).toBe(400);
    // A plain edit that sends the holder back unchanged is fine.
    expect((await call('ivy', 'PATCH', `/assets/assets/${a._id}`, { name: 'MacBook Pro', assignedUserId: { _id: ids.jo }, status: 'assigned' })).status).toBe(200);
    expect((await call('ivy', 'POST', `/assets/assets/${a._id}/check-out`, { userId: ids.dev, note: 'Jo moved teams' })).status).toBe(200);
    const back = await call('ivy', 'POST', `/assets/assets/${a._id}/check-in`, { condition: 'scratched' });
    expect([back.body.data.status, back.body.data.assignedUserId ?? null]).toEqual(['in_stock', null]);

    const detail = await call('ivy', 'GET', `/assets/assets/${a._id}`);
    expect(detail.body.data.history.map((h: { action: string }) => h.action)).toEqual(['checked_in', 'transferred', 'checked_out', 'created']);
    const transfer = detail.body.data.history[1];
    expect([transfer.fromUserId.name, transfer.toUserId.name]).toEqual(['jo', 'dev']);
    const jo = await call('ivy', 'GET', `/assets/people/${ids.jo}/history`);
    expect(jo.body.data).toHaveLength(1);
    expect(jo.body.data[0].held[0].to).toBeTruthy();
    expect(jo.body.data[0].holdsNow).toBe(false);

    // Handed out once: it is retired or disposed, never deleted.
    expect((await call('ivy', 'DELETE', `/assets/assets/${a._id}`)).status).toBe(400);
    expect((await call('ivy', 'POST', `/assets/assets/${a._id}/retire`, { note: 'Old' })).body.data.status).toBe('retired');
    expect((await call('ivy', 'POST', `/assets/assets/${a._id}/check-out`, { userId: ids.jo })).status).toBe(400);
    // Disposal goes through Lifecycle with approval (AUT-211); a retired asset can come back to stock.
    expect((await call('ivy', 'POST', `/assets/assets/${a._id}/retire`, { dispose: true })).status).toBe(400);
    expect((await call('ivy', 'POST', `/assets/assets/${a._id}/restore`, {})).body.data.status).toBe('in_stock');
    const kept = await Asset.findById(a._id).lean();
    expect(kept?.history.map((h) => h.action).slice(-2)).toEqual(['retired', 'restored']);

    await flushAuditLogs();
    const actions = (await AuditLog.find({ resourceType: 'asset', resourceId: a._id }).lean()).map((l) => l.action).sort();
    expect(actions).toEqual(
      // Check-out and check-in go through the one handover path (AUT-336), which logs them as handovers.
      ['assets.handover.in', 'assets.handover.out', 'assets.asset.created', 'assets.asset.restored', 'assets.asset.retired', 'assets.handover.transfer', 'assets.asset.updated'].sort()
    );
  });

  it('repair keeps the holder, and a fresh mistake can still be deleted', async () => {
    const a = await newAsset();
    await call('ivy', 'POST', `/assets/assets/${a._id}/check-out`, { userId: ids.jo });
    expect((await call('ivy', 'PATCH', `/assets/assets/${a._id}`, { status: 'in_repair' })).body.data.status).toBe('in_repair');
    expect((await call('ivy', 'PATCH', `/assets/assets/${a._id}`, { status: 'assigned' })).body.data.status).toBe('assigned');
    const fresh = await newAsset({ name: 'Typo' });
    expect((await call('ivy', 'DELETE', `/assets/assets/${fresh._id}`)).status).toBe(200);
    await flushAuditLogs();
    expect(await AuditLog.exists({ action: 'assets.asset.deleted', resourceId: fresh._id })).toBeTruthy();
  });
});

describe('one check-out path (AUT-336)', () => {
  it('signs a handover from Inventory, transfers straight to the next person, and closes it on check-in', async () => {
    const { AssetHandover } = await import('./lifecycle/lifecycle.models');
    const a = await newAsset();
    await call('ivy', 'POST', `/assets/assets/${a._id}/check-out`, { userId: ids.jo, condition: 'new' });
    expect(await AssetHandover.countDocuments({ assetId: a._id, userId: ids.jo, returnedAt: null })).toBe(1);
    await call('ivy', 'POST', `/assets/assets/${a._id}/check-out`, { userId: ids.dev, condition: 'a small dent' });
    expect(await AssetHandover.countDocuments({ assetId: a._id, returnedAt: null })).toBe(1);
    expect(await AssetHandover.countDocuments({ assetId: a._id, userId: ids.dev, returnedAt: null })).toBe(1);
    const back = await call('ivy', 'POST', `/assets/assets/${a._id}/check-in`, { status: 'in_repair' });
    expect(back.body.data.status).toBe('in_repair');
    expect(await AssetHandover.countDocuments({ assetId: a._id, returnedAt: null })).toBe(0);
  });
});

