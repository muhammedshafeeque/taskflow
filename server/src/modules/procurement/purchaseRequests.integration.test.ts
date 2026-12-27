/**
 * AUT-201: purchase requests from Me, vendor quotes and the chosen quote, turning a request into a PO, the budget
 * check on project and department, and the PO as a PDF sent to the vendor.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { procurementRoutes } from './procurement.routes';
import { selfServiceRouter } from '../me/selfService.routes';
import { authMiddleware } from '../../middleware/auth.middleware';
import { errorHandler } from '../../middleware/errorHandler';
import { Role } from '../roles/role.model';
import { User } from '../auth/user.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { createToken } from '../apiTokens/apiToken.service';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { Project } from '../projects/project.model';
import { HrmsEmployee } from '../hrms/models/hrmsEmployee.model';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { PurchaseOrder } from './models/purchaseOrder.model';
import { VendorProfile } from './models/vendorProfile.model';
import { LegalEntity } from '../core/models/legalEntity.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { pdfText } from '../billing/pdf/pdfText.testUtil';
import * as email from '../../services/email.service';

jest.mock('../../services/email.service', () => {
  const fns: Record<string, unknown> = { __esModule: true, tfEmailWrap: (x: string) => x, escapeHtml: (x: string) => x, emailSendingEnabled: () => true };
  return new Proxy(fns, { get: (t, name: string) => (name in t ? t[name] : (t[name] = jest.fn().mockResolvedValue(undefined))) });
});
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const P = TASK_FLOW_PERMISSIONS.TASKFLOW.PROCUREMENT;
const S = TASK_FLOW_PERMISSIONS.TASKFLOW.SELF;

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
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
  app.use('/api/me/hr', authMiddleware, selfServiceRouter);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

/** sam is any employee; alma buys; farah approves. */
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  const [staff, buyer, approver] = await Role.create([
    { name: 'Staff', permissions: [S.PROFILE.READ] },
    { name: 'Buyer', permissions: [S.PROFILE.READ, P.DASHBOARD.READ, P.VENDOR.LIST, P.VENDOR.MANAGE, P.PO.LIST, P.PO.CREATE, P.PO.MANAGE, P.SETTINGS.MANAGE] },
    { name: 'Approver', permissions: [P.PO.LIST, P.PO.APPROVE] },
  ]);
  const org = await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() });
  orgId = String(org._id);
  for (const [name, roleId] of Object.entries({ sam: staff._id, alma: buyer._id, farah: approver._id })) {
    const u = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false, roleId });
    await OrganizationMember.create({ organization: org._id, user: u._id, role: 'org_member', status: 'active' });
    ids[name] = String(u._id);
    tokens[name] = (await createToken(ids[name], orgId, { name: 't' })).token;
  }
  await HrmsEmployee.create({ taskflowOrganizationId: org._id, userId: ids.sam, name: 'Sam', email: 'sam@example.com', department: 'Design', employeeCode: 'E1', status: 'active', joinedDate: new Date('2025-01-01') } as never);
  ids.vendorA = String((await CrmAccount.create({ taskflowOrganizationId: org._id, name: 'Acme', type: 'vendor' }))._id);
  ids.vendorB = String((await CrmAccount.create({ taskflowOrganizationId: org._id, name: 'Bolt', type: 'vendor' }))._id);
  await VendorProfile.create({ taskflowOrganizationId: org._id, accountId: ids.vendorB, contacts: [{ name: 'Bo', email: 'orders@bolt.example', primary: true }] } as never);
  const project = (await Project.create({ name: 'Website', key: 'WEB', taskflowOrganizationId: org._id, lead: ids.alma, budgetAmount: 2000, budgetCurrency: 'USD' } as never)) as unknown as { _id: unknown };
  ids.project = String(project._id);
  await LegalEntity.create({ taskflowOrganizationId: org._id, name: 'Co India', legalName: 'Co India Pvt Ltd', isDefault: true, address: { line1: '1 MG Road', city: 'Kochi', country: 'IN' }, taxRegistrations: [{ type: 'GSTIN', number: '32ABCDE1234F1Z5' }] });
  (email.sendCustomerEmail as unknown as jest.Mock).mockClear();
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  await flushAuditLogs();
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('purchase requests (AUT-201)', () => {
  it('goes from a request in Me, through quotes, to a draft PO the requester can follow', async () => {
    expect((await call('sam', 'POST', '/me/hr/purchase-requests', { item: 'Laptop' })).status).toBe(400);
    const made = await call('sam', 'POST', '/me/hr/purchase-requests', { item: 'Design laptop', reason: 'Mine is 6 years old', estimatedCost: 1500, currency: 'USD', projectId: ids.project });
    expect(made.status).toBe(201);
    const pr = made.body.data;
    expect([pr.number, pr.status, pr.department]).toEqual(['PR-0001', 'submitted', 'Design']);
    // Staff can't see or work on the procurement side.
    expect((await call('sam', 'GET', '/procurement/requests')).status).toBe(403);

    const q1 = await call('alma', 'POST', `/procurement/requests/${pr._id}/quotes`, { vendorAccountId: ids.vendorA, amount: 1400, reference: 'Q-1' });
    expect(q1.body.data.status).toBe('quoting');
    const q2 = await call('alma', 'POST', `/procurement/requests/${pr._id}/quotes`, { vendorAccountId: ids.vendorB, amount: 1450, leadTimeDays: 2 });
    const bolt = q2.body.data.quotes.find((q: { amount: number }) => q.amount === 1450);
    // With quotes, one must be chosen with a reason before a PO.
    expect((await call('alma', 'POST', `/procurement/requests/${pr._id}/convert`, {})).status).toBe(400);
    expect((await call('alma', 'POST', `/procurement/requests/${pr._id}/choose`, { quoteId: bolt._id })).status).toBe(400);
    expect((await call('alma', 'POST', `/procurement/requests/${pr._id}/choose`, { quoteId: bolt._id, reason: 'Delivers in 2 days' })).status).toBe(200);
    const converted = await call('alma', 'POST', `/procurement/requests/${pr._id}/convert`, {});
    expect(converted.status).toBe(201);
    expect(converted.body.data.status).toBe('converted');
    const po = await PurchaseOrder.findById(converted.body.data.purchaseOrderId._id).lean();
    expect([po?.status, po?.total, String(po?.vendorAccountId), String(po?.projectId), po?.department, String(po?.purchaseRequestId)]).toEqual(['draft', 1450, ids.vendorB, ids.project, 'Design', pr._id]);
    // No second PO from the same request, and it can't be withdrawn any more.
    expect((await call('alma', 'POST', `/procurement/requests/${pr._id}/convert`, {})).status).toBe(400);
    expect((await call('sam', 'POST', `/me/hr/purchase-requests/${pr._id}/cancel`, {})).status).toBe(400);

    const mine = await call('sam', 'GET', '/me/hr/purchase-requests');
    expect(mine.body.data).toHaveLength(1);
    expect(mine.body.data[0].purchaseOrderId.poNumber).toBe(po?.poNumber);
    expect(mine.body.data[0].purchaseOrderId.status).toBe('draft');
  });

  it('lets the requester withdraw an open request, and procurement turn one down with a reason', async () => {
    const a = (await call('sam', 'POST', '/me/hr/purchase-requests', { item: 'Monitor', reason: 'Second screen' })).body.data;
    const b = (await call('sam', 'POST', '/me/hr/purchase-requests', { item: 'Chair', reason: 'Back pain' })).body.data;
    expect((await call('alma', 'POST', `/me/hr/purchase-requests/${a._id}/cancel`, {})).status).toBe(404);
    expect((await call('sam', 'POST', `/me/hr/purchase-requests/${a._id}/cancel`, {})).body.data.status).toBe('cancelled');
    expect((await call('alma', 'POST', `/procurement/requests/${b._id}/reject`, {})).status).toBe(400);
    expect((await call('alma', 'POST', `/procurement/requests/${b._id}/reject`, { reason: 'Use the spare in stock' })).body.data.status).toBe('rejected');
  });
});

describe('budget check on POs (AUT-201)', () => {
  const draft = async (total: number, extra: Record<string, unknown> = {}) => {
    const r = await call('alma', 'POST', '/procurement/pos', { title: 'Buy', vendorAccountId: ids.vendorA, currency: 'USD', lines: [{ description: 'x', quantity: 1, unitPrice: total }], ...extra });
    expect(r.status).toBe(201);
    return r.body.data._id as string;
  };

  it('warns by default and keeps the warning, or refuses when set to block', async () => {
    const first = await draft(1500, { projectId: ids.project });
    expect((await call('alma', 'PATCH', `/procurement/pos/${first}/status`, { status: 'pending_approval' })).status).toBe(200);
    const second = await draft(800, { projectId: ids.project });
    const budget = await call('alma', 'GET', `/procurement/pos/${second}/budget`);
    expect(budget.body.data.lines[0]).toMatchObject({ kind: 'project', budget: 2000, committed: 1500, remainingBefore: 500, remainingAfter: -300, over: true });
    const list = await call('alma', 'GET', '/procurement/pos');
    expect(list.body.data.find((p: { _id: string }) => p._id === second).budget.over).toBe(true);
    expect((await call('alma', 'PATCH', `/procurement/pos/${second}/status`, { status: 'pending_approval' })).status).toBe(200);
    expect((await PurchaseOrder.findById(second).lean())?.budgetWarning).toMatch(/over budget by USD 300.00/);

    expect((await call('alma', 'PUT', '/procurement/settings', { budgetAction: 'block', departmentBudgets: [{ department: 'Design', year: new Date().getUTCFullYear(), amount: 1000, currency: 'USD' }] })).status).toBe(200);
    const third = await draft(100, { projectId: ids.project });
    expect((await call('alma', 'PATCH', `/procurement/pos/${third}/status`, { status: 'pending_approval' })).status).toBe(400);
    // Department budget on its own.
    const dept = await draft(900, { department: 'design' });
    expect((await call('alma', 'PATCH', `/procurement/pos/${dept}/status`, { status: 'pending_approval' })).status).toBe(200);
    const dept2 = await draft(200, { department: 'Design' });
    const r = await call('alma', 'PATCH', `/procurement/pos/${dept2}/status`, { status: 'pending_approval' });
    expect([r.status, r.body.message]).toEqual([400, expect.stringMatching(/Department Design .* over budget by USD 100.00/)]);
    // A project from another workspace is refused.
    expect((await call('alma', 'POST', '/procurement/pos', { title: 'x', vendorAccountId: ids.vendorA, projectId: String(new mongoose.Types.ObjectId()), lines: [{ description: 'x', quantity: 1, unitPrice: 1 }] })).status).toBe(400);
  });
});

describe('PO as a PDF sent to the vendor (AUT-201)', () => {
  it('makes the PDF from the legal entity and sends it, which marks the PO ordered', async () => {
    const id = (await call('alma', 'POST', '/procurement/pos', { title: 'Cables', vendorAccountId: ids.vendorB, currency: 'USD', lines: [{ description: 'HDMI cable', quantity: 4, unitPrice: 10 }] })).body.data._id as string;
    expect((await call('alma', 'POST', `/procurement/pos/${id}/send`, {})).status).toBe(400);
    expect((await call('alma', 'PATCH', `/procurement/pos/${id}/status`, { status: 'pending_approval' })).status).toBe(200);
    expect((await call('farah', 'PATCH', `/procurement/pos/${id}/status`, { status: 'approved' })).status).toBe(200);

    const res = await fetch(`${base}/api/procurement/pos/${id}/pdf`, { headers: { Authorization: `Bearer ${tokens.alma}` } });
    expect(res.headers.get('content-type')).toMatch(/pdf/);
    const text = pdfText(Buffer.from(await res.arrayBuffer())).join(' ');
    expect(text).toContain('PURCHASE ORDER');
    expect(text).toContain('Co India Pvt Ltd');
    expect(text).toContain('32ABCDE1234F1Z5');
    expect(text).toContain('HDMI cable');
    expect(text).toContain('Bolt');

    expect((await call('farah', 'POST', `/procurement/pos/${id}/send`, {})).status).toBe(403);
    expect((await call('alma', 'POST', `/procurement/pos/${id}/send`, { to: 'not-an-email' })).status).toBe(400);
    const sent = await call('alma', 'POST', `/procurement/pos/${id}/send`, {});
    expect(sent.status).toBe(200);
    expect(sent.body.data.status).toBe('ordered');
    const mail = (email.sendCustomerEmail as unknown as jest.Mock).mock.calls.at(-1)!;
    expect(mail[0]).toBe('orders@bolt.example');
    expect(mail[3][0]).toMatchObject({ contentType: 'application/pdf' });
    const po = await PurchaseOrder.findById(id).lean();
    expect([po?.sentToVendorEmail, po?.sentToVendorCount, Boolean(po?.sentToVendorAt), Boolean(po?.orderedDate)]).toEqual(['orders@bolt.example', 1, true, true]);
    // Sending again is counted and leaves it ordered; recording a send made outside works too.
    expect((await call('alma', 'POST', `/procurement/pos/${id}/send`, { manual: true })).body.data.status).toBe('ordered');
    expect((await PurchaseOrder.findById(id).lean())?.sentToVendorCount).toBe(2);
  });
});
