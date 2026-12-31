/** AUT-350: every audit entry carries its workspace; the list and export keep to the active one. */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { errorHandler } from '../../middleware/errorHandler';
import { apiRoutes } from '../../routes';
import { createToken } from '../apiTokens/apiToken.service';
import { User } from '../auth/user.model';
import { Role } from '../roles/role.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { forgetWorkspaceStatus } from '../organizations/workspaceStatus';
import { AuditLog } from './auditLog.model';
import { flushAuditLogs, logAudit } from './logAudit';

jest.mock('../../services/email.service', () => new Proxy({}, { get: (t: Record<string, unknown>, name: string) => (name === '__esModule' ? true : name === 'then' ? undefined : ['tfEmailWrap', 'escapeHtml', 'tfCta'].includes(name) ? (s: string) => s : (t[name] ??= jest.fn().mockResolvedValue(undefined))) }));
jest.mock('../notifications/domainNotify', () => ({ notifyUsers: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
const id: Record<string, string> = {};
const token: Record<string, string> = {};
async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token[who]}` }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json: { message?: string; data?: any } = {}; // eslint-disable-line @typescript-eslint/no-explicit-any
  try { json = JSON.parse(text); } catch { /* csv */ }
  return { status: res.status, body: json, text };
}

beforeAll(async () => {
  delete process.env.WORKSPACE_ROLES;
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
  forgetWorkspaceStatus();
  const role = await Role.create({ name: 'Auditor', permissions: ['taskflow.platform.audit.read'] });
  for (const name of ['amy', 'ben', 'root']) id[name] = String((await User.create({ email: `${name}@co.test`, name, password: 'Passw0rd!x', mustChangePassword: false, roleId: role._id, role: name === 'root' ? 'admin' : 'user' }))._id);
  id.a = String((await Organization.create({ name: 'Alpha', slug: 'alpha', createdBy: id.amy }))._id);
  id.b = String((await Organization.create({ name: 'Beta', slug: 'beta', createdBy: id.ben }))._id);
  await OrganizationMember.create([
    { organization: id.a, user: id.amy, role: 'org_admin' },
    { organization: id.b, user: id.ben, role: 'org_admin' },
    // Root is in both, so the old "by member" scope would mix them up.
    { organization: id.a, user: id.root, role: 'org_member' },
    { organization: id.b, user: id.root, role: 'org_member' },
  ]);
  token.amy = (await createToken(id.amy, id.a, { name: 't' })).token;
  token.ben = (await createToken(id.ben, id.b, { name: 't' })).token;
  token.rootA = (await createToken(id.root, id.a, { name: 't' })).token;
});

it('sets the workspace on new entries from the request, and lists and exports only the active workspace’s', async () => {
  expect((await call('amy', 'PATCH', `/organizations/${id.a}`, { name: 'Alpha Ltd' })).status).toBe(200);
  expect((await call('ben', 'PATCH', `/organizations/${id.b}`, { name: 'Beta Ltd' })).status).toBe(200);
  logAudit({ userId: id.root, action: 'platform.settings.update', resourceType: 'platform', platform: true });
  await flushAuditLogs();
  const renamed = await AuditLog.findOne({ action: 'organization.updated', resourceId: id.a }).lean();
  expect(String(renamed?.taskflowOrganizationId)).toBe(id.a);
  expect(renamed?.meta).toMatchObject({ before: { name: 'Alpha' }, after: { name: 'Alpha Ltd' } });

  const listA = (await call('amy', 'GET', '/audit-logs?limit=50')).body.data.data.map((e: { action: string; resourceId?: string }) => `${e.action}:${e.resourceId}`);
  expect(listA).toContain(`organization.updated:${id.a}`);
  expect(listA).not.toContain(`organization.updated:${id.b}`);
  expect(listA).not.toContain('platform.settings.update:undefined');

  // Server-level entries are for platform admins only.
  expect((await call('amy', 'GET', '/audit-logs?scope=platform')).status).toBe(403);
  const platform = (await call('rootA', 'GET', '/audit-logs?scope=platform')).body.data.data.map((e: { action: string }) => e.action);
  expect(platform).toEqual(['platform.settings.update']);

  const csv = await call('amy', 'GET', '/audit-logs/export');
  expect(csv.status).toBe(200);
  expect(csv.text.split('\n')[0]).toBe('time,workspace,workspace_id,actor,actor_email,action,resource_type,resource_id,project,ip,details');
  expect(csv.text).toContain(`Alpha Ltd,${id.a}`);
  expect(csv.text).not.toContain(id.b);
});
