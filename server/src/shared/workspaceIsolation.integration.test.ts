/**
 * AUT-338: two workspaces, one person in each with every permission. For each route family, a record made in
 * workspace B can't be read, changed or deleted from workspace A (404), and an id from B can't be saved into
 * a record in A (400).
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { errorHandler } from '../middleware/errorHandler';
import { apiRoutes } from '../routes';
import { createToken } from '../modules/apiTokens/apiToken.service';
import { flushAuditLogs } from '../modules/auditLogs/logAudit';
import { User } from '../modules/auth/user.model';
import { Role } from '../modules/roles/role.model';
import { Organization } from '../modules/organizations/organization.model';
import { OrganizationMember } from '../modules/organizations/organizationMember.model';
import { ProjectMember } from '../modules/projects/projectMember.model';
import { ALL_PROJECT_PERMISSIONS, ALL_TASK_FLOW_PERMISSIONS } from './constants/permissions';

jest.mock('../services/email.service', () => new Proxy({}, { get: (t: Record<string, unknown>, name: string) => (name === '__esModule' ? true : ['tfEmailWrap', 'escapeHtml', 'tfCta'].includes(name) ? (s: string) => s : (t[name] ??= jest.fn().mockResolvedValue(undefined))) }));
jest.mock('../modules/notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined), notifyUsers: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(240_000);


let mongo: MongoMemoryServer;
let server: Server;
let base = '';
const id: Record<string, string> = {};
const token: Record<string, string> = {};

async function call(who: 'a' | 'b', method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token[who]}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } }; // eslint-disable-line @typescript-eslint/no-explicit-any
}
async function made(who: 'a' | 'b', path: string, body: unknown): Promise<string> {
  const r = await call(who, 'POST', path, body);
  if (r.status >= 300) throw new Error(`${path}: ${r.status} ${JSON.stringify(r.body)}`);
  const d = r.body.data;
  return String(d?._id ?? d?.id ?? d?.page?._id ?? d?.ticket?._id);
}

beforeAll(async () => {
  process.env.RATE_LIMIT_DISABLED = 'true';
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/api', apiRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const role = await Role.create({ name: 'Everything', permissions: [...ALL_TASK_FLOW_PERMISSIONS] });
  const by = new mongoose.Types.ObjectId();
  for (const w of ['a', 'b'] as const) {
    const org = await Organization.create({ name: w.toUpperCase(), slug: `ws-${w}`, createdBy: by });
    id[`org_${w}`] = String(org._id);
    const u = await User.create({ email: `${w}@ws.test`, name: `Person ${w}`, password: 'Passw0rd!x', mustChangePassword: false, roleId: role._id });
    id[w] = String(u._id);
    await OrganizationMember.create({ organization: org._id, user: u._id, role: 'org_member', status: 'active' });
    token[w] = (await createToken(id[w], id[`org_${w}`], { name: 't' })).token;
  }

  // Records in each workspace, made through the API as that workspace's person.
  for (const w of ['a', 'b'] as const) {
    id[`project_${w}`] = await made(w, '/projects', { name: `Project ${w}`, key: `P${w.toUpperCase()}`, lead: id[w] });
    await ProjectMember.updateOne({ project: id[`project_${w}`], user: id[w] }, { $set: { permissions: [...ALL_PROJECT_PERMISSIONS] } }, { upsert: true });
    id[`issue_${w}`] = await made(w, '/issues', { project: id[`project_${w}`], title: `Issue ${w}` });
    id[`account_${w}`] = await made(w, '/crm/accounts', { name: `Account ${w}` });
    id[`asset_${w}`] = await made(w, '/assets/assets', { name: `Laptop ${w}`, category: 'laptop' });
    id[`vendor_${w}`] = await made(w, '/procurement/vendors', { name: `Vendor ${w}` });
    id[`employee_${w}`] = await made(w, '/hrms/employees', { name: `Employee ${w}` });
    id[`ticket_${w}`] = await made(w, '/service/tickets', { subject: `Ticket ${w}` });
    id[`contract_${w}`] = await made(w, '/contracts', { title: `Contract ${w}`, kind: 'msa', accountId: id[`account_${w}`], startDate: '2027-01-01', endDate: '2027-12-31', value: 10, currency: 'USD' });
  }
});
afterAll(async () => {
  await flushAuditLogs();
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});

/** What each family exposes by id: where to read, change (and with what) and delete. */
const FAMILIES: Array<{ name: string; key: string; read: (x: string) => string; update?: [string, (x: string) => string, unknown]; remove?: (x: string) => string }> = [
  { name: 'users', key: 'user', read: (x) => `/users/${x}`, update: ['PATCH', (x) => `/users/${x}`, { name: 'Changed' }] },
  { name: 'projects', key: 'project', read: (x) => `/projects/${x}`, update: ['PATCH', (x) => `/projects/${x}`, { name: 'Changed' }], remove: (x) => `/projects/${x}` },
  { name: 'issues', key: 'issue', read: (x) => `/issues/${x}`, update: ['PATCH', (x) => `/issues/${x}`, { title: 'Changed' }], remove: (x) => `/issues/${x}` },
  { name: 'CRM accounts', key: 'account', read: (x) => `/crm/accounts/${x}`, update: ['PATCH', (x) => `/crm/accounts/${x}`, { name: 'Changed' }], remove: (x) => `/crm/accounts/${x}` },
  { name: 'HR employees', key: 'employee', read: (x) => `/hrms/employees/${x}/details`, update: ['PATCH', (x) => `/hrms/employees/${x}`, { name: 'Changed' }], remove: (x) => `/hrms/employees/${x}` },
  { name: 'assets', key: 'asset', read: (x) => `/assets/assets/${x}`, update: ['PATCH', (x) => `/assets/assets/${x}`, { name: 'Changed' }], remove: (x) => `/assets/assets/${x}` },
  { name: 'vendors', key: 'vendor', read: (x) => `/procurement/vendors/${x}`, update: ['PATCH', (x) => `/procurement/vendors/${x}`, { name: 'Changed' }] },
  { name: 'contracts', key: 'contract', read: (x) => `/contracts/${x}`, update: ['PATCH', (x) => `/contracts/${x}`, { title: 'Changed' }], remove: (x) => `/contracts/${x}` },
  { name: 'service desk tickets', key: 'ticket', read: (x) => `/service/tickets/${x}` },
];

describe('a record from another workspace answers 404', () => {
  for (const f of FAMILIES) {
    it(`${f.name}: read, change and delete by id`, async () => {
      const own = f.key === 'user' ? id.a : id[`${f.key}_a`];
      const theirs = f.key === 'user' ? id.b : id[`${f.key}_b`];
      // Their own record still works, so a 404 below means the workspace check, not a broken route.
      expect((await call('a', 'GET', f.read(own))).status).toBe(200);
      const got: Record<string, number> = { read: (await call('a', 'GET', f.read(theirs))).status };
      if (f.update) got.update = (await call('a', f.update[0], f.update[1](theirs), f.update[2])).status;
      if (f.remove) got.delete = (await call('a', 'DELETE', f.remove(theirs))).status;
      expect(got).toEqual(Object.fromEntries(Object.keys(got).map((k) => [k, 404])));
      // And the record in B is untouched.
      expect((await call('b', 'GET', f.read(theirs))).status).toBe(200);
    });
  }
});

describe('an id from another workspace is refused when saved (400)', () => {
  it('a project lead', async () => {
    expect((await call('a', 'POST', '/projects', { name: 'Leak', key: 'LEAK', lead: id.b })).status).toBe(400);
  });
  it('an issue in another workspace’s project', async () => {
    const r = await call('a', 'POST', '/issues', { project: id.project_b, title: 'Leak' });
    expect([400, 403, 404]).toContain(r.status);
  });
  it('the person a device is handed to', async () => {
    expect((await call('a', 'POST', `/assets/assets/${id.asset_a}/check-out`, { userId: id.b })).status).toBe(400);
  });
  it('the account a contract is for', async () => {
    const r = await call('a', 'POST', '/contracts', { title: 'Leak', kind: 'msa', accountId: id.account_b, startDate: '2027-01-01', endDate: '2027-12-31', value: 1, currency: 'USD' });
    expect(r.status).toBe(400);
  });
  it('a service desk ticket’s account', async () => {
    const r = await call('a', 'POST', '/service/tickets', { subject: 'Leak', accountId: id.account_b });
    expect(r.status).toBe(400);
  });
});
