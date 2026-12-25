/**
 * AUT-161: entering, approving and paying a vendor bill are separate rights. Whoever entered a bill can't approve it,
 * paying needs its own right, approved bills can't be edited, and a bill chain decides with amount levels.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { accountsRoutes } from '../accounts/accounts.routes';
import { approvalsRoutes } from '../approvals/approvals.routes';
import { errorHandler } from '../../middleware/errorHandler';
import { Role } from '../roles/role.model';
import { User } from '../auth/user.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { createToken } from '../apiTokens/apiToken.service';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { VendorBill } from './ledger.models';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';

jest.mock('../../services/email.service', () => new Proxy({}, { get: (_t, name) => (name === '__esModule' ? true : name === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const T = TASK_FLOW_PERMISSIONS.TASKFLOW;
const B = T.ACCOUNTS.BILL;
let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let orgId = '';
let vendorId = '';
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
  app.use('/api/accounts', accountsRoutes);
  app.use('/api/approvals', approvalsRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongo?.stop();
});

/** clerk enters bills (and also holds approve, to prove self-approval is refused); boss and cfo approve; payer pays. */
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  const [clerkRole, approverRole, payerRole, adminRole] = await Role.create([
    { name: 'AP clerk', permissions: [B.LIST, B.MANAGE, B.APPROVE] },
    { name: 'Approver', permissions: [B.LIST, B.APPROVE] },
    { name: 'Payer', permissions: [B.LIST, B.PAY] },
    { name: 'Admin', permissions: [B.LIST, B.MANAGE, T.APPROVALS.POLICY.MANAGE] },
  ]);
  const org = await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() });
  orgId = String(org._id);
  const roleOf = { clerk: clerkRole._id, boss: approverRole._id, cfo: approverRole._id, payer: payerRole._id, admin: adminRole._id };
  for (const [name, roleId] of Object.entries(roleOf)) {
    const u = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false, roleId });
    await OrganizationMember.create({ organization: org._id, user: u._id, role: 'org_member', status: 'active' });
    ids[name] = String(u._id);
    tokens[name] = (await createToken(ids[name], orgId, { name: 't' })).token;
  }
  vendorId = String((await CrmAccount.create({ taskflowOrganizationId: org._id, name: 'Globex', type: 'vendor' }))._id);
});

const newBill = async (unitPrice = 500) => (await call('clerk', 'POST', '/accounts/books/bills', { vendorAccountId: vendorId, lines: [{ description: 'Parts', unitPrice }] })).body.data;
const statusOf = async (id: string) => (await VendorBill.findById(id).lean())!.status;

it('refuses self-approval and keeps paying a separate right', async () => {
  const bill = await newBill();
  // The person who entered it can't approve it, even holding the approve right.
  const self = await call('clerk', 'PATCH', `/accounts/books/bills/${bill._id}`, { status: 'approved' });
  expect(self.status).toBe(403);
  expect(await statusOf(bill._id)).toBe('draft');
  // Approvers can't edit or enter bills; payers can't approve.
  expect((await call('boss', 'PATCH', `/accounts/books/bills/${bill._id}`, { notes: 'x' })).status).toBe(403);
  expect((await call('payer', 'PATCH', `/accounts/books/bills/${bill._id}`, { status: 'approved' })).status).toBe(403);

  expect((await call('clerk', 'PATCH', `/accounts/books/bills/${bill._id}`, { status: 'pending_approval' })).status).toBe(200);
  expect((await call('clerk', 'PATCH', `/accounts/books/bills/${bill._id}`, { notes: 'changed while waiting' })).status).toBe(400);
  expect((await call('boss', 'PATCH', `/accounts/books/bills/${bill._id}`, { status: 'approved' })).status).toBe(200);
  expect(await VendorBill.findById(bill._id).lean()).toMatchObject({ status: 'approved', approvedBy: new mongoose.Types.ObjectId(ids.boss) });

  // Editing after approval is blocked; paying needs the pay right.
  expect((await call('clerk', 'PATCH', `/accounts/books/bills/${bill._id}`, { notes: 'late change' })).status).toBe(400);
  expect((await call('clerk', 'POST', `/accounts/books/bills/${bill._id}/pay`, {})).status).toBe(403);
  expect((await call('payer', 'POST', `/accounts/books/bills/${bill._id}/pay`, {})).status).toBe(200);
  expect(await statusOf(bill._id)).toBe('paid');
});

it('runs bills through the bill chain with amount levels', async () => {
  const put = await call('admin', 'PUT', '/approvals/policies/bill', {
    enabled: true,
    steps: [
      { name: 'Manager', kind: 'users', userIds: [ids.boss] },
      { name: 'CFO', kind: 'users', userIds: [ids.cfo], aboveAmount: 1000 },
    ],
  });
  expect(put.status).toBe(200);

  const small = await newBill(500);
  expect((await call('boss', 'PATCH', `/accounts/books/bills/${small._id}`, { status: 'approved' })).status).toBe(400); // send it first
  await call('clerk', 'PATCH', `/accounts/books/bills/${small._id}`, { status: 'pending_approval' });
  // The CFO isn't on the step for this amount.
  expect((await call('cfo', 'PATCH', `/accounts/books/bills/${small._id}`, { status: 'approved' })).status).toBe(403);
  expect((await call('boss', 'PATCH', `/accounts/books/bills/${small._id}`, { status: 'approved' })).status).toBe(200);
  expect(await statusOf(small._id)).toBe('approved');

  const big = await newBill(5000);
  await call('clerk', 'PATCH', `/accounts/books/bills/${big._id}`, { status: 'pending_approval' });
  const first = await call('boss', 'PATCH', `/accounts/books/bills/${big._id}`, { status: 'approved' });
  expect(first.body.data).toMatchObject({ status: 'pending_approval', awaitingNextApproval: true });
  expect((await call('cfo', 'PATCH', `/accounts/books/bills/${big._id}`, { status: 'approved' })).status).toBe(200);
  expect(await statusOf(big._id)).toBe('approved');

  // An approver sending one back rejects it, and it returns to draft.
  const third = await newBill(300);
  await call('clerk', 'PATCH', `/accounts/books/bills/${third._id}`, { status: 'pending_approval' });
  expect((await call('boss', 'PATCH', `/accounts/books/bills/${third._id}`, { status: 'draft', note: 'Wrong vendor' })).status).toBe(200);
  expect(await statusOf(third._id)).toBe('draft');
});
