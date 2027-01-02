/**
 * AUT-133: contract permissions follow the contract's kind, renewal access only reaches renewal fields, SLA
 * access reaches no contract, and CRM record scope applies to contracts through their account or deal.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { errorHandler } from '../../middleware/errorHandler';
import { apiRoutes } from '../../routes';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { contractScopesToKeep } from '../../migrations/migrateDataScopes';
import { createToken } from '../apiTokens/apiToken.service';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { User } from '../auth/user.model';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { CrmContract } from '../crm/models/crmContract.model';
import { CrmDeal } from '../crm/models/crmDeal.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { Role } from '../roles/role.model';

jest.setTimeout(120_000);

const T = TASK_FLOW_PERMISSIONS.TASKFLOW;
const C = T.CONTRACTS;
const K = T.CRM.CONTRACT;
const ALL = T.CRM.SCOPE.ALL;
const ROLES: Record<string, string[]> = {
  mona: [C.MSA.MANAGE, ALL], // MSAs only
  rita: [C.RETAINER.MANAGE, ALL], // retainers and AMCs only
  rene: [C.RENEWAL.MANAGE, ALL], // renewals only
  sam: [C.SLA.READ, C.SLA.MANAGE, ALL], // SLA policies only
  carl: [K.LIST, K.READ, K.CREATE, K.UPDATE, K.DELETE, ALL], // every contract
  sara: [K.LIST, K.READ, T.CRM.DEAL.READ], // own records only
};

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let org: string;
const id: Record<string, string> = {};
const token: Record<string, string> = {};
const ct: Record<string, string> = {};

async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token[who]}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}
const titles = (rows: Array<{ title: string }>) => rows.map((r) => r.title).sort();

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/api', apiRoutes);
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

beforeEach(async () => {
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  org = String((await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() }))._id);
  for (const [name, permissions] of Object.entries(ROLES)) {
    const role = await Role.create({ name, permissions });
    const u = await User.create({ email: `${name}@co.test`, name, password: 'Passw0rd!x', mustChangePassword: false, roleId: role._id });
    id[name] = String(u._id);
    await OrganizationMember.create({ organization: org, user: u._id, role: 'org_member', status: 'active' });
    token[name] = (await createToken(id[name], org, { name: 't' })).token;
  }
  const own = { taskflowOrganizationId: org };
  const northwind = String((await CrmAccount.create({ ...own, name: 'Northwind', ownerId: id.sara }))._id);
  const contoso = String((await CrmAccount.create({ ...own, name: 'Contoso', ownerId: id.carl }))._id);
  const saraDeal = String((await CrmDeal.create({ ...own, title: 'Upsell', pipelineId: new mongoose.Types.ObjectId(), stageId: new mongoose.Types.ObjectId(), accountId: contoso, ownerId: id.sara }))._id);
  const make = async (key: string, extra: Record<string, unknown>) => {
    ct[key] = String((await CrmContract.create({ ...own, title: key, status: 'active', value: 1000, startDate: new Date('2027-01-01'), notes: 'private terms', ...extra }))._id);
  };
  await make('NW MSA', { kind: 'msa', accountId: northwind, endDate: new Date('2027-12-31') });
  await make('Contoso retainer', { kind: 'retainer', accountId: contoso, endDate: new Date('2027-12-31') });
  await make('Contoso hourly', { kind: 'hourly', accountId: contoso, hourlyRate: 50, supportPeriod: 'lifelong_with_payment' });
  await make('Contoso upsell', { kind: 'other', accountId: contoso, dealId: saraDeal, endDate: new Date('2027-06-30') });
});

describe('per-kind permissions', () => {
  it('MSA access reads and changes MSAs only', async () => {
    const list = await call('mona', 'GET', '/contracts');
    expect(list.status).toBe(200);
    expect(titles(list.body.data)).toEqual(['NW MSA']);
    expect((await call('mona', 'PATCH', `/contracts/${ct['NW MSA']}`, { value: 2000 })).status).toBe(200);
    expect((await call('mona', 'PATCH', `/contracts/${ct['Contoso retainer']}`, { value: 1 })).status).toBe(404);
    expect((await call('mona', 'DELETE', `/contracts/${ct['Contoso retainer']}`)).status).toBe(404);
    expect((await call('mona', 'GET', `/contracts/${ct['Contoso hourly']}`)).status).toBe(404);
    const make = (kind: string) => call('mona', 'POST', '/contracts', { title: 'New', kind, accountId: (list.body.data[0].accountId as { _id: string })._id, startDate: '2027-02-01' });
    expect((await make('retainer')).status).toBe(403);
    expect((await make('msa')).status).toBe(201);
  });

  it("retainer access can't turn a retainer into an MSA", async () => {
    expect((await call('rita', 'PATCH', `/contracts/${ct['Contoso retainer']}`, { value: 3000 })).status).toBe(200);
    const res = await call('rita', 'PATCH', `/contracts/${ct['Contoso retainer']}`, { kind: 'msa' });
    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/MSAs/);
  });

  it('renewal access sees only renewal fields and changes only renewal fields', async () => {
    const list = await call('rene', 'GET', '/contracts');
    expect(titles(list.body.data)).toEqual(['Contoso retainer', 'Contoso upsell', 'NW MSA']);
    const msa = list.body.data.find((c: { title: string }) => c.title === 'NW MSA');
    expect(msa.limited).toBe(true);
    expect(msa.notes).toBeUndefined();
    expect(msa.endDate).toBeTruthy();

    expect((await call('rene', 'PATCH', `/contracts/${ct['NW MSA']}`, { endDate: '2028-12-31', autoRenew: true })).status).toBe(200);
    expect((await call('rene', 'PATCH', `/contracts/${ct['NW MSA']}`, { value: 1 })).status).toBe(403);
    expect((await call('rene', 'PATCH', `/contracts/${ct['NW MSA']}`, { status: 'draft' })).status).toBe(403);
    expect((await call('rene', 'GET', `/contracts/${ct['NW MSA']}/burn-down`)).status).toBe(404);
    expect((await call('rene', 'DELETE', `/contracts/${ct['NW MSA']}`)).status).toBe(403);
    expect((await CrmContract.findById(ct['NW MSA']).lean())?.value).toBe(1000);
  });

  it('SLA access reaches the SLA policies but no contract', async () => {
    expect((await call('sam', 'GET', '/contracts')).status).toBe(403);
    expect((await call('sam', 'GET', `/contracts/${ct['NW MSA']}`)).status).toBe(403);
    expect((await call('sam', 'GET', '/contracts/sla/policies')).status).toBe(200);
  });

  it('CRM contract access covers every kind', async () => {
    const list = await call('carl', 'GET', '/contracts');
    expect(list.body.data).toHaveLength(4);
    expect((await call('carl', 'PATCH', `/contracts/${ct['Contoso hourly']}`, { notes: 'ok' })).status).toBe(200);
  });
});

describe('CRM record scope', () => {
  it('reaches contracts through an owned account or an owned deal, in both contract APIs', async () => {
    for (const path of ['/contracts', '/crm/contracts']) {
      const list = await call('sara', 'GET', path);
      expect(list.status).toBe(200);
      expect(titles(list.body.data)).toEqual(['Contoso upsell', 'NW MSA']);
    }
    expect((await call('sara', 'GET', `/crm/contracts/${ct['Contoso retainer']}`)).status).toBe(404);
    expect((await call('sara', 'GET', `/contracts/${ct['Contoso retainer']}/burn-down`)).status).toBe(404);
    expect((await call('sara', 'GET', `/crm/contracts/${ct['Contoso upsell']}`)).status).toBe(200);
    const dash = await call('sara', 'GET', '/contracts/dashboard');
    expect(dash.status).toBe(200);
    expect(dash.body.data.summary?.total ?? dash.body.data.byStatus.reduce((s: number, b: { count: number }) => s + b.count, 0)).toBe(2);
    // The copy under /crm was removed (AUT-445).
    expect((await call('sara', 'GET', '/crm/contracts-dashboard')).status).toBe(404);
  });
});

describe('keeping existing access on upgrade', () => {
  it('adds "everyone" only where contract rights stand without lead, deal or scope rights', () => {
    expect(contractScopesToKeep([C.MSA.MANAGE])).toEqual([ALL]);
    expect(contractScopesToKeep([K.READ])).toEqual([ALL]);
    expect(contractScopesToKeep([C.SLA.READ])).toEqual([]);
    expect(contractScopesToKeep([K.READ, T.CRM.DEAL.READ])).toEqual([]);
    expect(contractScopesToKeep([K.READ, T.CRM.SCOPE.TEAM])).toEqual([]);
    expect(contractScopesToKeep([T.CRM.DEAL.READ])).toEqual([]);
  });
});
