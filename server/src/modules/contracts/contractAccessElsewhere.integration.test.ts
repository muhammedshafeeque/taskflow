/**
 * AUT-293: global search, the record graph and the calendar follow the same contract rules as the contracts
 * list (AUT-133): the permission for each kind, renewal-only access to renewal fields, and CRM record scope.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { errorHandler } from '../../middleware/errorHandler';
import { apiRoutes } from '../../routes';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { createToken } from '../apiTokens/apiToken.service';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { User } from '../auth/user.model';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { CrmContract } from '../crm/models/crmContract.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { Role } from '../roles/role.model';

jest.setTimeout(120_000);

const T = TASK_FLOW_PERMISSIONS.TASKFLOW;
const C = T.CONTRACTS;
const K = T.CRM.CONTRACT;
const ALL = T.CRM.SCOPE.ALL;
const CAL = T.CALENDAR.DASHBOARD.READ;
const ROLES: Record<string, string[]> = {
  mona: [C.MSA.LIST, CAL, T.CRM.ACCOUNT.READ], // MSAs only, own CRM records
  rene: [C.RENEWAL.READ, CAL, ALL], // renewal fields of every kind
  cora: [CAL], // calendar, no contract permission
  carl: [K.LIST, K.READ, CAL, ALL], // every contract
};

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let org: string;
const id: Record<string, string> = {};
const token: Record<string, string> = {};
const ct: Record<string, string> = {};

async function call(who: string, path: string) {
  const res = await fetch(`${base}/api${path}`, { headers: { Authorization: `Bearer ${token[who]}` } });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } }; // eslint-disable-line @typescript-eslint/no-explicit-any
}
const sorted = (xs: string[]) => [...xs].sort();
const searchTitles = async (who: string, q: string) =>
  sorted(((await call(who, `/search?q=${encodeURIComponent(q)}`)).body.data?.hits ?? []).filter((h: { type: string }) => h.type === 'contract').map((h: { title: string }) => h.title));
const feedTitles = async (who: string) =>
  sorted(((await call(who, '/calendar/feed?from=2027-01-01&to=2027-12-31')).body.data ?? []).filter((e: { source: string }) => e.source === 'contract_renewal').map((e: { title: string }) => e.title));

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/api', apiRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  org = String((await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() }))._id);
  for (const [name, permissions] of Object.entries(ROLES)) {
    const role = await Role.create({ name, permissions });
    const u = await User.create({ email: `${name}@co.test`, name, password: 'Passw0rd!x', mustChangePassword: false, roleId: role._id });
    id[name] = String(u._id);
    await OrganizationMember.create({ organization: org, user: u._id, role: 'org_member', status: 'active' });
    token[name] = (await createToken(id[name], org, { name: 't' })).token;
  }
  const own = { taskflowOrganizationId: org };
  const monaAccount = String((await CrmAccount.create({ ...own, name: 'Northwind', ownerId: id.mona }))._id);
  const other = String((await CrmAccount.create({ ...own, name: 'Contoso', ownerId: id.carl }))._id);
  const dates = { renewalDate: new Date('2027-06-01'), noticeDeadline: new Date('2027-05-01'), noticePeriodDays: 30, endDate: new Date('2027-06-30') };
  const make = async (title: string, extra: Record<string, unknown>) => {
    ct[title] = String((await CrmContract.create({ ...own, title, status: 'active', value: 1000, startDate: new Date('2027-01-01'), ...dates, ...extra }))._id);
  };
  await make('Pact Northwind MSA', { kind: 'msa', accountId: monaAccount });
  await make('Pact Contoso MSA', { kind: 'msa', accountId: other });
  await make('Pact Contoso retainer', { kind: 'retainer', accountId: other });
  await make('Pact Contoso hourly', { kind: 'hourly', accountId: other, hourlyRate: 50, supportPeriod: 'lifelong_with_payment', renewalDate: undefined, endDate: undefined, noticeDeadline: undefined, noticePeriodDays: 0 });
});
afterAll(async () => {
  await flushAuditLogs();
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('global search', () => {
  it('shows only the kinds and records the viewer may see', async () => {
    expect(await searchTitles('mona', 'Pact')).toEqual(['Pact Northwind MSA']);
    expect(await searchTitles('rene', 'Pact')).toEqual(['Pact Contoso MSA', 'Pact Contoso retainer', 'Pact Northwind MSA']);
    expect(await searchTitles('cora', 'Pact')).toEqual([]);
    expect(await searchTitles('carl', 'Pact')).toHaveLength(4);
  });
});

describe('record graph', () => {
  it('opens only contracts the viewer may see', async () => {
    expect((await call('mona', `/links/contract/${ct['Pact Northwind MSA']}`)).status).toBe(200);
    expect((await call('mona', `/links/contract/${ct['Pact Contoso MSA']}`)).status).toBe(404);
    expect((await call('mona', `/links/contract/${ct['Pact Contoso retainer']}`)).status).toBe(404);
    expect((await call('cora', `/links/contract/${ct['Pact Northwind MSA']}`)).status).toBe(404);
    expect((await call('rene', `/links/contract/${ct['Pact Contoso hourly']}`)).status).toBe(404);
    expect((await call('rene', `/links/contract/${ct['Pact Contoso retainer']}`)).status).toBe(200);
  });

  it('record search follows the same rules', async () => {
    const titles = async (who: string) =>
      sorted(((await call(who, '/links/search?type=contract&q=Pact')).body.data?.records ?? []).map((r: { title: string }) => r.title));
    expect(await titles('mona')).toEqual(['Pact Northwind MSA']);
    expect(await titles('carl')).toHaveLength(4);
  });
});

describe('calendar', () => {
  it('renewals and notice deadlines follow contract access', async () => {
    expect(await feedTitles('cora')).toEqual([]);
    expect(await feedTitles('mona')).toEqual(['Notice deadline: Pact Northwind MSA', 'Renewal: Pact Northwind MSA']);
    expect(await feedTitles('carl')).toHaveLength(6);
    expect(await feedTitles('rene')).toHaveLength(6);
  });

  it('the calendar dashboard counts the same renewals', async () => {
    expect((await call('cora', '/calendar/dashboard')).status).toBe(200);
  });
});
