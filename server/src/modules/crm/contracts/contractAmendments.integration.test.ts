/**
 * AUT-138: an MSA with statements of work under it shows their rolled-up value, a SOW inherits the MSA's
 * terms, amendments change a contract only once approved and keep the original visible with a full value
 * history, and an approved change request makes a draft amendment on the project's statement of work.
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
import { AuditLog } from '../../auditLogs/auditLog.model';
import { flushAuditLogs } from '../../auditLogs/logAudit';
import { CrmAccount } from '../models/crmAccount.model';
import { CrmContract } from '../models/crmContract.model';
import { ChangeRequest } from '../../requirements/requirement.models';
import { draftAmendmentFromChangeRequest } from './contractAmendments.service';
import { TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';

jest.mock('../../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

const CRM = TASK_FLOW_PERMISSIONS.TASKFLOW.CRM;
const MANAGER = [CRM.CONTRACT.LIST, CRM.CONTRACT.READ, CRM.CONTRACT.CREATE, CRM.CONTRACT.UPDATE, CRM.CONTRACT.DELETE, CRM.SCOPE.ALL];

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let token = '';
let userId = '';
let acme = '';
let globex = '';

type Res = { status: number; body: { success?: boolean; message?: string; data?: any } };
async function call(method: string, path: string, body?: unknown): Promise<Res> {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Res['body'] };
}

async function create(body: Record<string, unknown>) {
  const r = await call('POST', '/contracts', { startDate: '2027-01-01', endDate: '2027-12-31', currency: 'USD', accountId: acme, status: 'draft', ...body });
  return r;
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/api/contracts', contractsRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const role = await Role.create({ name: 'Contracts manager', permissions: MANAGER });
  const org = await Organization.create({ name: 'Northwind Studio', slug: 'aut138', createdBy: new mongoose.Types.ObjectId() });
  const u = await User.create({ email: 'sam@example.com', name: 'Sam', password: 'Passw0rd!x', mustChangePassword: false, roleId: role._id });
  await OrganizationMember.create({ organization: org._id, user: u._id, role: 'org_member', status: 'active' });
  userId = String(u._id);
  token = (await createToken(userId, String(org._id), { name: 't' })).token;
  acme = String((await CrmAccount.create({ taskflowOrganizationId: org._id, name: 'Acme' }))._id);
  globex = String((await CrmAccount.create({ taskflowOrganizationId: org._id, name: 'Globex' }))._id);
});

afterAll(async () => {
  await flushAuditLogs();
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongo?.stop();
});

let msa = '';
let sow1 = '';

describe('MSA and statements of work', () => {
  it('puts statements of work only under an MSA of the same customer', async () => {
    msa = String((await create({ title: 'Acme MSA', kind: 'msa', value: 0, hourlyRate: 150 })).body.data._id);
    const otherMsa = String((await create({ title: 'Globex MSA', kind: 'msa', accountId: globex })).body.data._id);
    const retainer = String((await create({ title: 'Plain retainer', kind: 'retainer', value: 100 })).body.data._id);

    expect((await create({ title: 'Wrong customer', kind: 'other', parentContractId: otherMsa })).body.message).toMatch(/different customer/);
    expect((await create({ title: 'Nested MSA', kind: 'msa', parentContractId: msa })).status).toBe(400);
    expect((await create({ title: 'Under a retainer', kind: 'other', parentContractId: retainer })).body.message).toMatch(/only sit under an MSA/);

    const a = await create({ title: 'SOW 1: discovery', kind: 'retainer', value: 10000, hoursIncluded: 40, parentContractId: msa });
    expect(a.status).toBe(201);
    sow1 = String(a.body.data._id);
    await create({ title: 'SOW 2: build', kind: 'other', value: 5000, parentContractId: msa });
    await create({ title: 'SOW 3: EU rollout', kind: 'other', value: 3000, currency: 'EUR', parentContractId: msa });
    const dropped = String((await create({ title: 'SOW 4: dropped', kind: 'other', value: 900, parentContractId: msa })).body.data._id);
    await call('PATCH', `/contracts/${dropped}`, { status: 'cancelled', cancelReason: 'Out of scope' });
  });

  it('rolls the statements of work up on the MSA, per currency, leaving out cancelled ones', async () => {
    const r = await call('GET', `/contracts/${msa}`);
    expect(r.body.data.sows.map((s: { title: string }) => s.title)).toHaveLength(4);
    expect(r.body.data.committedByCurrency).toEqual(expect.arrayContaining([
      { currency: 'USD', value: 15000 },
      { currency: 'EUR', value: 3000 },
    ]));
    expect(r.body.data.committedByCurrency).toHaveLength(2);
  });

  it('shows a statement of work the MSA terms it inherits until it sets its own', async () => {
    const r = await call('GET', `/contracts/${sow1}`);
    expect(r.body.data.parent).toMatchObject({ title: 'Acme MSA' });
    expect(r.body.data.inheritedTerms.hourlyRate).toMatchObject({ value: 150, from: 'msa' });
    await call('PATCH', `/contracts/${sow1}`, { hourlyRate: 120 });
    expect((await call('GET', `/contracts/${sow1}`)).body.data.inheritedTerms.hourlyRate).toMatchObject({ value: 120, from: 'own' });
  });

  it('keeps an MSA with statements of work an MSA, and refuses to delete it', async () => {
    expect((await call('PATCH', `/contracts/${msa}`, { kind: 'other' })).body.message).toMatch(/must stay an MSA/);
    const del = await call('DELETE', `/contracts/${msa}`);
    expect(del.status).toBe(409);
    expect(del.body.message).toMatch(/statements of work/);
  });
});

describe('amendments', () => {
  it('changes the contract only once approved, keeps the original and the history', async () => {
    expect((await call('POST', `/contracts/${sow1}/amendments`, { changes: { hoursDelta: 20 } })).status).toBe(400);
    expect((await call('POST', `/contracts/${sow1}/amendments`, { reason: 'Nothing', changes: {} })).status).toBe(400);
    const draft = await call('POST', `/contracts/${sow1}/amendments`, { reason: 'Extra discovery workshops', effectiveDate: '2027-03-01', changes: { hoursDelta: 20 } });
    expect(draft.status).toBe(201);
    const a1 = draft.body.data.amendments[0];
    expect(a1).toMatchObject({ number: 1, status: 'draft', changes: { hoursDelta: 20 } });
    expect(draft.body.data.hoursIncluded).toBe(40);

    const approved = await call('POST', `/contracts/${sow1}/amendments/${a1._id}/approve`);
    expect(approved.status).toBe(200);
    const c = approved.body.data;
    expect(c.hoursIncluded).toBe(60);
    expect(c.original).toMatchObject({ hoursIncluded: 40, value: 10000 });
    expect(c.amendments[0]).toMatchObject({ status: 'approved', before: { hoursIncluded: 40 }, after: { hoursIncluded: 60 } });
    const last = c.valueHistory[c.valueHistory.length - 1];
    expect(last).toMatchObject({ source: 'amendment', amendmentNumber: 1, changes: [{ field: 'hoursIncluded', from: 40, to: 60 }] });
    expect((await call('POST', `/contracts/${sow1}/amendments/${a1._id}/approve`)).status).toBe(409);
  });

  it('raises the value, records direct edits too, and can drop a draft with a reason', async () => {
    const a2 = (await call('POST', `/contracts/${sow1}/amendments`, { reason: 'Second phase', changes: { valueDelta: 2500 } })).body.data.amendments[1];
    const after = (await call('POST', `/contracts/${sow1}/amendments/${a2._id}/approve`)).body.data;
    expect(after.value).toBe(12500);
    expect(after.original.value).toBe(10000);

    const edited = (await call('PATCH', `/contracts/${sow1}`, { value: 12000 })).body.data;
    expect(edited.valueHistory[edited.valueHistory.length - 1]).toMatchObject({ source: 'edit', changes: [{ field: 'value', from: 12500, to: 12000 }] });

    const a3 = (await call('POST', `/contracts/${sow1}/amendments`, { reason: 'Maybe', changes: { valueDelta: -50000 } })).body.data.amendments[2];
    expect((await call('POST', `/contracts/${sow1}/amendments/${a3._id}/approve`)).body.message).toMatch(/negative/);
    expect((await call('POST', `/contracts/${sow1}/amendments/${a3._id}/cancel`, {})).status).toBe(400);
    const dropped = (await call('POST', `/contracts/${sow1}/amendments/${a3._id}/cancel`, { reason: 'Customer said no' })).body.data;
    expect(dropped.amendments[2]).toMatchObject({ status: 'cancelled', cancelReason: 'Customer said no' });
    expect(dropped.value).toBe(12000);

    await flushAuditLogs();
    const actions = (await AuditLog.find({ resourceType: 'crm_contract', resourceId: sow1 }).lean()).map((x) => x.action);
    expect(actions).toEqual(expect.arrayContaining(['contract.amendment_created', 'contract.amendment_approved', 'contract.amendment_cancelled']));
  });
});

describe('change orders from delivery', () => {
  it('turns an approved change request into one draft amendment on the project statement of work', async () => {
    const project = new mongoose.Types.ObjectId();
    await CrmContract.updateOne({ _id: sow1 }, { $set: { projectId: project } });
    const cr = await ChangeRequest.create({
      project,
      key: 'CR-3',
      title: 'Add SSO',
      description: 'Single sign-on with the customer directory',
      costImpact: 1800,
      currency: 'USD',
      scheduleImpactDays: 14,
      hoursImpact: 40,
      status: 'approved',
      createdBy: new mongoose.Types.ObjectId(userId),
    });
    const before = await CrmContract.findById(sow1).lean();
    const c = await draftAmendmentFromChangeRequest(cr);
    expect(c).not.toBeNull();
    const a = c!.amendments!.find((x) => x.source === 'change_request')!;
    expect(a).toMatchObject({ status: 'draft', changeRequestKey: 'CR-3', reason: 'Change request CR-3: Add SSO', changes: { valueDelta: 1800, hoursDelta: 40, scope: 'Single sign-on with the customer directory' } });
    expect(new Date(a.changes.endDate!).getTime()).toBe(new Date(before!.endDate!).getTime() + 14 * 86_400_000);
    // Only once per change request, and nothing changes until it is approved.
    expect(await draftAmendmentFromChangeRequest(cr)).toBeNull();
    expect((await CrmContract.findById(sow1).lean())!.value).toBe(before!.value);
  });

  it('does nothing for a project without a contract', async () => {
    const cr = await ChangeRequest.create({ project: new mongoose.Types.ObjectId(), key: 'CR-9', title: 'X', costImpact: 10, createdBy: new mongoose.Types.ObjectId(userId) });
    expect(await draftAmendmentFromChangeRequest(cr)).toBeNull();
  });
});

describe('contracted value per customer over time (AUT-297)', () => {
  it('reports each customer by month and currency, from going live, with amendments applied when approved', async () => {
    const orgId = (await CrmAccount.findById(acme).lean())!.taskflowOrganizationId;
    const live = await CrmContract.create({ taskflowOrganizationId: orgId, title: 'Report retainer', kind: 'retainer', accountId: globex, status: 'active', value: 12000, currency: 'EUR', startDate: new Date('2025-01-01') });
    await CrmContract.updateOne(
      { _id: live._id },
      {
        $set: {
          createdAt: new Date('2025-01-05'),
          original: { value: 10000 },
          statusHistory: [{ at: new Date('2025-02-03'), from: 'draft', to: 'active' }],
          valueHistory: [{ at: new Date('2025-04-20'), source: 'amendment', amendmentNumber: 1, changes: [{ field: 'value', from: 10000, to: 12000 }] }],
        },
      },
      { timestamps: false }
    );
    const r = await call('GET', '/contracts/reports/contracted-value?from=2025-01&to=2025-05');
    expect(r.status).toBe(200);
    expect(r.body.data.months).toEqual(['2025-01', '2025-02', '2025-03', '2025-04', '2025-05']);
    const row = r.body.data.rows.find((x: { customer: { name: string }; currency: string }) => x.customer.name === 'Globex' && x.currency === 'EUR');
    expect(row.values).toEqual([0, 10000, 10000, 12000, 12000]);
    expect(r.body.data.totals.find((t: { currency: string }) => t.currency === 'EUR').values[3]).toBeGreaterThanOrEqual(12000);
    expect((await call('GET', '/contracts/reports/contracted-value?from=2025-13&to=2025-05')).status).toBe(400);
  });
});
