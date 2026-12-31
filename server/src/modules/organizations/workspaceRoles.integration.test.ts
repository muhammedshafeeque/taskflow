/** AUT-347: a role per workspace. Admin in one workspace, Member in another, with grants kept per workspace. */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { errorHandler } from '../../middleware/errorHandler';
import { apiRoutes } from '../../routes';
import { createToken } from '../apiTokens/apiToken.service';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { User } from '../auth/user.model';
import { Role } from '../roles/role.model';
import { permissionsFor } from '../auth/accessProfile';
import { SYSTEM_ADMIN_PERMISSIONS } from '../../shared/constants/accessRoleTemplates';
import { Organization } from './organization.model';
import { OrganizationMember } from './organizationMember.model';
import { forgetWorkspaceStatus } from './workspaceStatus';

jest.mock('../../services/email.service', () => new Proxy({}, { get: (t: Record<string, unknown>, name: string) => (name === '__esModule' ? true : ['tfEmailWrap', 'escapeHtml', 'tfCta'].includes(name) ? (s: string) => s : (t[name] ??= jest.fn().mockResolvedValue(undefined))) }));
jest.mock('../notifications/domainNotify', () => ({ notifyUsers: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
const id: Record<string, string> = {};
const token: Record<string, string> = {};
async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token[who]}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

beforeAll(async () => {
  process.env.WORKSPACE_ROLES = 'true';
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
  delete process.env.WORKSPACE_ROLES;
  await flushAuditLogs();
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  forgetWorkspaceStatus();
  const by = new mongoose.Types.ObjectId();
  id.a = String((await Organization.create({ name: 'A', slug: 'a', createdBy: by }))._id);
  id.b = String((await Organization.create({ name: 'B', slug: 'b', createdBy: by }))._id);
  const admin = await Role.create({ name: 'Admin', permissions: SYSTEM_ADMIN_PERMISSIONS });
  const member = await Role.create({ name: 'Member', permissions: ['taskflow.self.profile.read'].filter(Boolean) as string[] }).catch(() => Role.create({ name: 'Member', permissions: [] }));
  id.adminRole = String(admin._id);
  id.memberRole = String(member._id);
  id.ownB = String((await Role.create({ name: 'B only', permissions: ['auth.user.read'], taskflowOrganizationId: id.b }))._id);
  for (const name of ['sam', 'kim']) id[name] = String((await User.create({ email: `${name}@co.test`, name, password: 'Passw0rd!x', mustChangePassword: false, roleId: member._id }))._id);
  // Sam runs A and is an ordinary member in B.
  await OrganizationMember.create([
    { organization: id.a, user: id.sam, role: 'org_member', roleId: admin._id },
    { organization: id.b, user: id.sam, role: 'org_member', roleId: member._id },
    { organization: id.a, user: id.kim, role: 'org_member' },
    { organization: id.b, user: id.kim, role: 'org_member' },
  ]);
  token.samA = (await createToken(id.sam, id.a, { name: 'a' })).token;
  token.samB = (await createToken(id.sam, id.b, { name: 'b' })).token;
});

it('is Admin in one workspace and Member in another', async () => {
  const user = (await User.findById(id.sam).lean())!;
  expect(await permissionsFor(user as never, id.a)).toContain('taskflow.workspace.manage');
  expect(await permissionsFor(user as never, id.b)).not.toContain('taskflow.workspace.manage');
  // workspace.manage stands in for org_admin.
  expect((await call('samA', 'PATCH', `/organizations/${id.a}`, { description: 'Ours' })).status).toBe(200);
  expect((await call('samB', 'PATCH', `/organizations/${id.b}`, { description: 'Ours' })).status).toBe(403);
});

it('lists and edits only this workspace’s roles and the shared ones', async () => {
  const inA = (await call('samA', 'GET', '/roles')).body.data.map((r: { name: string }) => r.name).sort();
  expect(inA).toEqual(['Admin', 'Member']);
  const made = await call('samA', 'POST', '/roles', { name: 'A helpers', permissions: ['auth.user.read'] });
  expect(made.status).toBe(201);
  expect(String((await Role.findById(made.body.data._id).lean())?.taskflowOrganizationId)).toBe(id.a);
  expect((await call('samA', 'PATCH', `/roles/${id.ownB}`, { name: 'Taken' })).status).toBe(404);
  // A role from another workspace can't be given here.
  expect((await call('samA', 'PATCH', `/organizations/${id.a}/members/${id.kim}`, { roleId: id.ownB })).status).toBe(400);
  expect((await call('samA', 'PATCH', `/organizations/${id.a}/members/${id.kim}`, { roleId: made.body.data._id })).status).toBe(200);
  const kim = (await User.findById(id.kim).lean())!;
  expect(await permissionsFor(kim as never, id.a)).toContain('auth.user.read');
  expect(await permissionsFor(kim as never, id.b)).not.toContain('auth.user.read');
});

it('keeps a grant made in one workspace in that workspace', async () => {
  const r = await call('samA', 'PATCH', `/users/${id.kim}/permissions`, { granted: ['auth.user.read'], revoked: [], reason: 'Covering the desk' });
  expect(r.status).toBeLessThan(300);
  expect((await OrganizationMember.findOne({ organization: id.a, user: id.kim }).lean())?.permissionOverrides).toBeTruthy();
  const kim = (await User.findById(id.kim).lean())!;
  expect(await permissionsFor(kim as never, id.a)).toContain('auth.user.read');
  expect(await permissionsFor(kim as never, id.b)).not.toContain('auth.user.read');
});
