import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { projectsRoutes } from './projects.routes';
import { errorHandler } from '../../middleware/errorHandler';
import { Role } from '../roles/role.model';
import { User } from '../auth/user.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { createToken } from '../apiTokens/apiToken.service';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';

jest.mock('../../services/email.service', () => new Proxy({}, { get: (_t, name) => (name === '__esModule' ? true : name === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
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
  app.use('/api/projects', projectsRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await flushAuditLogs();
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  const role = await Role.create({ name: 'Project creator', permissions: [TASK_FLOW_PERMISSIONS.PROJECT.PROJECT.CREATE] });
  const owner = await User.create({ email: 'owner@example.com', name: 'owner', password: 'Passw0rd!x', mustChangePassword: false });
  const org = await Organization.create({ name: 'Co', slug: 'co', createdBy: owner._id });
  for (const name of ['lead', 'outsider']) {
    const u = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false, roleId: role._id });
    ids[name] = String(u._id);
    await OrganizationMember.create({ organization: org._id, user: u._id, role: 'org_member', status: 'active' });
    tokens[name] = (await createToken(ids[name], String(org._id), { name: 't' })).token;
  }
});

async function makeProject(key: string) {
  const res = await call('lead', 'POST', '/projects', { name: `Project ${key}`, key, lead: ids.lead });
  expect(res.status).toBe(201);
  return String(res.body.data._id);
}

describe('project list for pickers and lists (AUT-284)', () => {
  it('pages past the first page, finds by name or key, and sends a light shape on request', async () => {
    for (const key of ['ALPHA', 'BETA', 'GAMMA', 'DELTA', 'KAN']) await makeProject(key);

    // Every page together holds every project, in name order.
    const first = await call('lead', 'GET', '/projects?page=1&limit=2');
    expect(first.body.data).toEqual(expect.objectContaining({ total: 5, page: 1, limit: 2, totalPages: 3 }));
    const keys: string[] = [];
    for (let page = 1; page <= first.body.data.totalPages; page += 1) {
      const res = await call('lead', 'GET', `/projects?page=${page}&limit=2`);
      keys.push(...res.body.data.data.map((p: { key: string }) => p.key));
    }
    expect(keys).toEqual(['ALPHA', 'BETA', 'DELTA', 'GAMMA', 'KAN']);

    // The full shape carries each project's config; the summary does not.
    const full = await call('lead', 'GET', '/projects?limit=100');
    expect(full.body.data.data[0].statuses?.length).toBeGreaterThan(0);
    const summary = await call('lead', 'GET', '/projects?limit=100&fields=summary');
    expect(summary.status).toBe(200);
    expect(summary.body.data.total).toBe(5);
    const row = summary.body.data.data[0];
    expect(row).toEqual(expect.objectContaining({ key: 'ALPHA', name: 'Project ALPHA', lead: expect.objectContaining({ name: 'lead' }), canEdit: true }));
    expect(row.statuses).toBeUndefined();
    expect(row.issueTypes).toBeUndefined();
    expect(row.priorities).toBeUndefined();
    expect(JSON.stringify(summary.body).length).toBeLessThan(JSON.stringify(full.body).length / 2);

    // q matches the name or the key, any case, and a pattern character is taken literally.
    const byKey = await call('lead', 'GET', '/projects?q=kan&fields=summary');
    expect(byKey.body.data.data.map((p: { key: string }) => p.key)).toEqual(['KAN']);
    const byName = await call('lead', 'GET', '/projects?q=project%20ga');
    expect(byName.body.data.data.map((p: { key: string }) => p.key)).toEqual(['GAMMA']);
    expect((await call('lead', 'GET', '/projects?q=.*')).body.data.total).toBe(0);

    // Someone on no project sees none.
    expect((await call('outsider', 'GET', '/projects?fields=summary')).body.data.total).toBe(0);
  });
});
