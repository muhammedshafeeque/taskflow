/**
 * AUT-142: with the workspace's contract chain on (legal above 50k, the CFO above 200k), activating a 100k MSA
 * asks legal, the requester can't approve it, and once approved it activates. A 20k contract passes. An
 * amendment that raises the value asks again for the new value, while a lower value passes.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { errorHandler } from '../../../middleware/errorHandler';
import { contractsRoutes } from '../../contracts/contracts.routes';
import { Role } from '../../roles/role.model';
import { User } from '../../auth/user.model';
import { Organization } from '../../organizations/organization.model';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { createToken } from '../../apiTokens/apiToken.service';
import { CustomerOrg } from '../../customer-portal/customer-org/customerOrg.model';
import { ApprovalPolicy, ApprovalRequest } from '../../approvals/approval.models';
import * as approvals from '../../approvals/approvals.service';
import { flushAuditLogs } from '../../auditLogs/logAudit';
import { TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';
import { raisesTerms, termsKey } from './contractApproval';

jest.mock('../../../services/email.service', () => new Proxy({}, { get: (_t, name) => (name === '__esModule' ? true : name === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.mock('../../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

const CRM = TASK_FLOW_PERMISSIONS.TASKFLOW.CRM;
const MANAGER = [CRM.CONTRACT.LIST, CRM.CONTRACT.READ, CRM.CONTRACT.CREATE, CRM.CONTRACT.UPDATE, CRM.CONTRACT.DELETE, CRM.SCOPE.ALL];

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let orgId = '';
let customerOrgId = '';
const ids: Record<string, string> = {};
const tokens: Record<string, string> = {};

type Res = { status: number; body: { success?: boolean; message?: string; data?: any } };
async function call(who: string, method: string, path: string, body?: unknown): Promise<Res> {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens[who]}` },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Res['body'] };
}

const pending = (contractId: string) => ApprovalRequest.findOne({ recordType: 'contract', recordId: contractId, status: 'pending' }).lean();

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/api/contracts', contractsRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const manager = await Role.create({ name: 'Contracts manager', permissions: MANAGER });
  const owner = new mongoose.Types.ObjectId();
  const org = await Organization.create({ name: 'Northwind Studio', slug: 'aut142', createdBy: owner });
  orgId = String(org._id);
  for (const name of ['sam', 'lena', 'carl']) {
    const u = await User.create({ email: `${name}@example.com`, name: name[0].toUpperCase() + name.slice(1), password: 'Passw0rd!x', mustChangePassword: false, roleId: manager._id });
    await OrganizationMember.create({ organization: org._id, user: u._id, role: 'org_member', status: 'active' });
    ids[name] = String(u._id);
    tokens[name] = (await createToken(ids[name], orgId, { name: 't' })).token;
  }
  customerOrgId = String((await CustomerOrg.create({ name: 'Acme', slug: 'acme142', contactEmail: 'ops@acme.test', createdBy: owner, taskflowOrganizationId: org._id }))._id);
  await ApprovalPolicy.create({
    taskflowOrganizationId: org._id,
    recordType: 'contract',
    enabled: true,
    steps: [
      { name: 'Legal', kind: 'users', userIds: [ids.lena], aboveAmount: 50000 },
      { name: 'CFO', kind: 'users', userIds: [ids.carl], aboveAmount: 200000 },
    ],
    fallbackUserIds: [],
  });
});

afterAll(async () => {
  await flushAuditLogs();
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongo?.stop();
});

async function draft(title: string, value: number) {
  const r = await call('sam', 'POST', '/contracts', { title, kind: 'msa', customerOrgId, startDate: '2027-01-01', endDate: '2027-12-31', value, currency: 'USD' });
  expect(r.status).toBe(201);
  return String(r.body.data._id);
}

describe('terms', () => {
  it('ties an approval to exact terms and spots raises and extensions', () => {
    expect(termsKey({ value: 100000, currency: 'usd', endDate: new Date('2027-12-31T00:00:00Z'), kind: 'msa' })).toBe('terms:100000:USD:2027-12-31:msa');
    expect(raisesTerms({ value: 100, endDate: new Date('2027-12-31') }, { value: 110, endDate: new Date('2027-12-31') })).toBe(true);
    expect(raisesTerms({ value: 100, endDate: new Date('2027-12-31') }, { value: 100, endDate: new Date('2028-06-30') })).toBe(true);
    expect(raisesTerms({ value: 100, endDate: new Date('2027-12-31') }, { value: 100, endDate: null })).toBe(true);
    expect(raisesTerms({ value: 100, endDate: new Date('2027-12-31') }, { value: 90, endDate: new Date('2027-06-30') })).toBe(false);
  });
});

describe('contract approval chain', () => {
  let msa = '';

  it('holds activating a 100k MSA for legal, and the requester can’t approve it', async () => {
    msa = await draft('Acme MSA', 100000);
    const r = await call('sam', 'PATCH', `/contracts/${msa}`, { status: 'active' });
    expect(r.status).toBe(409);
    expect(r.body.message).toMatch(/Sent for approval/);
    const req = await pending(msa);
    expect(req).toMatchObject({ amount: 100000, currency: 'USD', link: `/contracts/${msa}`, contentKey: 'terms:100000:USD:2027-12-31:msa' });
    expect(req!.title).toContain('MSA: Acme MSA for Acme');
    expect(req!.steps.map((s) => s.name)).toEqual(['Legal']);
    expect(req!.currentApproverIds.map(String)).toEqual([ids.lena]);

    const again = await call('sam', 'PATCH', `/contracts/${msa}`, { status: 'active' });
    expect(again.status).toBe(409);
    expect(again.body.message).toMatch(/Waiting for approval \(Legal\)/);
    await expect(approvals.decide(orgId, String(req!._id), { userId: ids.sam }, 'approve')).rejects.toThrow(/your own request/);
  });

  it('activates once approved', async () => {
    const req = await pending(msa);
    await approvals.decide(orgId, String(req!._id), { userId: ids.lena }, 'approve');
    const r = await call('sam', 'PATCH', `/contracts/${msa}`, { status: 'active' });
    expect(r.status).toBe(200);
    expect(r.body.data.status).toBe('active');
  });

  it('lets a contract below every threshold through, and a lower value or shorter term through', async () => {
    const small = await draft('Acme small SOW', 20000);
    expect((await call('sam', 'PATCH', `/contracts/${small}`, { status: 'active' })).status).toBe(200);
    expect(await pending(small)).toBeNull();
    expect((await call('sam', 'PATCH', `/contracts/${msa}`, { value: 95000 })).status).toBe(200);
  });

  it('asks again when an amendment raises the value, and applies it once approved', async () => {
    const created = await call('sam', 'POST', `/contracts/${msa}/amendments`, { reason: 'Extra module', effectiveDate: '2027-03-01', changes: { valueDelta: 15000 } });
    expect(created.status).toBe(201);
    const a = created.body.data.amendments[0];
    const held = await call('sam', 'POST', `/contracts/${msa}/amendments/${a._id}/approve`);
    expect(held.status).toBe(409);
    const req = await pending(msa);
    expect(req).toMatchObject({ amount: 110000, contentKey: 'terms:110000:USD:2027-12-31:msa' });
    expect(req!.title).toMatch(/value USD 95,000 to USD 110,000/);
    const c = (await call('sam', 'GET', `/contracts/${msa}`)).body.data;
    expect(c.value).toBe(95000);
    expect(c.amendments[0].status).toBe('draft');

    await approvals.decide(orgId, String(req!._id), { userId: ids.lena }, 'approve');
    const applied = await call('sam', 'POST', `/contracts/${msa}/amendments/${a._id}/approve`);
    expect(applied.status).toBe(200);
    expect(applied.body.data.value).toBe(110000);
  });

  it('asks the CFO too when an edit takes the value above 200k', async () => {
    const r = await call('sam', 'PATCH', `/contracts/${msa}`, { value: 250000 });
    expect(r.status).toBe(409);
    const req = await pending(msa);
    expect(req!.steps.map((s) => s.name)).toEqual(['Legal', 'CFO']);
  });

});
