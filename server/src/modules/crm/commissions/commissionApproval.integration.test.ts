/** AUT-96: commission is approved by someone else, moves only forward, and can run through an approval chain. */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { authMiddleware } from '../../../middleware/auth.middleware';
import { errorHandler } from '../../../middleware/errorHandler';
import { Role } from '../../roles/role.model';
import { User } from '../../auth/user.model';
import { Organization } from '../../organizations/organization.model';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { createToken } from '../../apiTokens/apiToken.service';
import { flushAuditLogs } from '../../auditLogs/logAudit';
import { AuditLog } from '../../auditLogs/auditLog.model';
import { ApprovalPolicy } from '../../approvals/approval.models';
import { approvalsRoutes } from '../../approvals/approvals.routes';
import { migrateCommissionApprovePermissionIfNeeded } from '../../../migrations/migrateCommissionApprovePermission';
import { CrmDeal } from '../models/crmDeal.model';
import { accrueDealCommission, CommissionEntry, CommissionPlan, commissionRoutes, voidDealCommission } from './commissions';

jest.mock('../../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const READ = 'taskflow.crm.commission.read';
const MANAGE = 'taskflow.crm.commission.manage';
const APPROVE = 'taskflow.crm.commission.approve';
const oid = () => new mongoose.Types.ObjectId();

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let org: mongoose.Types.ObjectId;
const id: Record<string, string> = {};
const token: Record<string, string> = {};

async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token[who]}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}
const patch = async (who: string, entry: string, body: unknown) => (await call(who, 'PATCH', `/commissions/entries/${entry}`, body)).status;
const read = async (entry: string) => (await CommissionEntry.findById(entry).lean())!;

/** Sara wins a deal of 50,000 on the 5% plan. */
async function win() {
  const deal = await CrmDeal.create({ taskflowOrganizationId: org, title: 'Northwind', pipelineId: oid(), stageId: oid(), ownerId: id.sara, status: 'won', value: 50_000, currency: 'USD' });
  await accrueDealCommission(String(deal._id));
  return { deal: String(deal._id), entry: String((await CommissionEntry.findOne({ dealId: deal._id }).lean())!._id) };
}
const chainOn = (userIds: string[]) =>
  ApprovalPolicy.create({ taskflowOrganizationId: org, recordType: 'commission', enabled: true, steps: [{ name: 'Finance', kind: 'users', userIds }] });

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/commissions', commissionRoutes);
  app.use('/approvals', authMiddleware, approvalsRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await flushAuditLogs();
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});
/** sara earns commission and holds every right; farah approves; mona manages plans and amounts only; rey reads. */
beforeEach(async () => {
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  org = (await Organization.create({ name: 'Co', slug: 'co', createdBy: oid() }))._id as mongoose.Types.ObjectId;
  for (const [name, permissions] of Object.entries({ sara: [READ, MANAGE, APPROVE], farah: [READ, MANAGE, APPROVE], mona: [READ, MANAGE], rey: [READ] })) {
    const role = await Role.create({ name, permissions });
    const u = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false, roleId: role._id });
    id[name] = String(u._id);
    await OrganizationMember.create({ organization: org, user: u._id, role: 'org_member', status: 'active' });
    token[name] = (await createToken(id[name], String(org), { name: 't' })).token;
  }
  await CommissionPlan.create({ taskflowOrganizationId: org, name: 'Senior', ratePct: 5, userIds: [id.sara] });
});

describe('without a chain', () => {
  it('the earner cannot decide or change their own entry; someone else with the right can', async () => {
    const { entry } = await win();
    expect((await read(entry)).amount).toBe(2500);
    for (const body of [{ status: 'approved' }, { status: 'void' }, { amount: 9000 }]) expect(await patch('sara', entry, body)).toBe(403);
    expect(await patch('mona', entry, { status: 'approved' })).toBe(403);
    expect(await patch('rey', entry, { status: 'approved' })).toBe(403);
    expect(await patch('farah', entry, { status: 'approved' })).toBe(200);
    expect(await patch('sara', entry, { status: 'paid' })).toBe(403);
    expect(await patch('farah', entry, { status: 'paid' })).toBe(200);
    expect(await read(entry)).toMatchObject({ status: 'paid', amount: 2500, paidAt: expect.any(Date) });
    await flushAuditLogs();
    expect((await AuditLog.find({ resourceId: entry }).lean()).map((a) => a.action).sort()).toEqual(['crm.commission.approved', 'crm.commission.paid']);
  });

  it('refuses moves that are not allowed (409) and unknown values (400)', async () => {
    const { entry } = await win();
    expect(await patch('farah', entry, { status: 'paid' })).toBe(409);
    expect(await patch('farah', entry, { status: 'pending' })).toBe(409);
    expect(await patch('farah', entry, { status: 'gold' })).toBe(400);
    expect(await patch('farah', entry, { status: { $ne: 'x' } })).toBe(400);
    for (const amount of ['lots', -5, null]) expect(await patch('farah', entry, { amount })).toBe(400);
    expect(await patch('farah', entry, { status: 'void' })).toBe(200);
    for (const status of ['pending', 'approved', 'paid', 'void']) expect(await patch('farah', entry, { status })).toBe(409);
    expect(await patch('farah', entry, { amount: 1 })).toBe(409);
  });

  it('a new amount on an approved entry needs approving again, unless an approver sets it', async () => {
    const { entry } = await win();
    await patch('farah', entry, { status: 'approved' });
    expect(await patch('farah', entry, { amount: 2600 })).toBe(200);
    expect(await read(entry)).toMatchObject({ status: 'approved', amount: 2600 });
    expect(await patch('mona', entry, { amount: 20_000 })).toBe(200);
    expect(await read(entry)).toMatchObject({ status: 'pending', amount: 20_000 });
  });

  it('comes back when a reopened deal is won again, but not when a person voided it', async () => {
    const { deal, entry } = await win();
    await voidDealCommission(deal);
    expect((await read(entry)).status).toBe('void');
    await CrmDeal.updateOne({ _id: deal }, { value: 40_000 });
    await accrueDealCommission(deal);
    expect(await read(entry)).toMatchObject({ status: 'pending', amount: 2000 });
    await patch('farah', entry, { status: 'void' });
    await accrueDealCommission(deal);
    expect((await read(entry)).status).toBe('void');
  });
});

describe('with an approval chain', () => {
  const queue = async (who: string) => (await call(who, 'GET', '/approvals/queue')).body.data as any[];

  it('waits in the queue of the chain, is decided there, and never by the earner', async () => {
    // rey holds no approve permission: being the chain's approver is enough.
    await chainOn([id.sara, id.rey]);
    const { entry } = await win();
    expect(await queue('sara')).toEqual([]);
    const [request] = await queue('rey');
    expect(request).toMatchObject({ recordType: 'commission', amount: 2500, currency: 'USD', title: 'Commission for sara: Northwind' });
    expect((await call('sara', 'POST', `/approvals/requests/${request._id}/decision`, { decision: 'approve' })).status).toBe(403);
    expect(await patch('sara', entry, { status: 'approved' })).toBe(403);
    expect(await patch('farah', entry, { status: 'approved' })).toBe(403); // not an approver of this chain
    expect((await read(entry)).status).toBe('pending');
    expect((await call('rey', 'POST', `/approvals/requests/${request._id}/decision`, { decision: 'approve' })).status).toBe(200);
    expect((await read(entry)).status).toBe('approved');
    expect(await patch('farah', entry, { status: 'paid' })).toBe(200);
  });

  it('works from the commission page too; a rejection voids, and a new amount starts again', async () => {
    await chainOn([id.farah]);
    const first = await win();
    expect(await patch('mona', first.entry, { amount: 3000 })).toBe(200);
    expect((await queue('farah'))[0].amount).toBe(3000);
    expect(await patch('farah', first.entry, { status: 'approved' })).toBe(200);
    expect(await patch('mona', first.entry, { amount: 4000 })).toBe(200);
    expect((await read(first.entry)).status).toBe('pending');
    expect(await queue('farah')).toHaveLength(1);
    expect(await patch('farah', first.entry, { status: 'void' })).toBe(200);
    expect((await read(first.entry)).status).toBe('void');
    expect(await queue('farah')).toEqual([]);
  });

  it('reopening the deal clears the queue, and recalculating sends entries from before the chain', async () => {
    const before = await win();
    await chainOn([id.farah]);
    expect(await queue('farah')).toEqual([]);
    expect((await call('mona', 'POST', '/commissions/recalculate', {})).status).toBe(200);
    expect(await queue('farah')).toHaveLength(1);
    await voidDealCommission(before.deal);
    expect(await queue('farah')).toEqual([]);
  });
});

it('roles that managed commission keep approving it after the update, once', async () => {
  expect(await migrateCommissionApprovePermissionIfNeeded()).toEqual({ roles: 1, users: 0 });
  const { entry } = await win();
  expect(await patch('mona', entry, { status: 'approved' })).toBe(200);
  await Role.updateOne({ name: 'mona' }, { $pull: { permissions: APPROVE } });
  expect(await migrateCommissionApprovePermissionIfNeeded()).toEqual({ roles: 0, users: 0 });
});
