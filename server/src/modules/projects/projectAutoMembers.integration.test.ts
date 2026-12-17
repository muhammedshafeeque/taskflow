/** AUT-90: who becomes a member of a project without being added, and who can open it. */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { apiRoutes } from '../../routes';
import { errorHandler } from '../../middleware/errorHandler';
import { Role } from '../roles/role.model';
import { User } from '../auth/user.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { createToken } from '../apiTokens/apiToken.service';
import { updatePermissionOverrides } from '../users/users.service';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { ProjectMember } from './projectMember.model';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

const FULL = ['project.project.create', 'project.project.read', 'project.project.update', 'project.project.delete'];
const ROLES: Record<string, string[]> = {
  full: FULL,
  // The office script's Project Manager: creates and edits projects, but may not delete them.
  pm: ['project.project.create', 'project.project.read', 'project.project.update'],
  viewer: ['taskflow.project.list_all'],
  plain: [],
};

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
const ids: Record<string, string> = {};
const orgs: Record<string, string> = {};
const tokens: Record<string, string> = {};

async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens[who]}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { data?: any } };
}
/** Creates a project led by its creator and returns its id. */
async function createProject(who: string, key: string): Promise<string> {
  const res = await call(who, 'POST', '/projects', { name: key, key, lead: ids[who], designationTemplateIds: [] });
  expect(res.status).toBe(201);
  return res.body.data._id;
}
const members = async (project: string) => {
  const users = (await ProjectMember.find({ project }).distinct('user')).map(String);
  return Object.keys(ids).filter((n) => users.includes(ids[n])).sort();
};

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
  for (const slug of ['a', 'b']) {
    orgs[slug] = String((await Organization.create({ name: slug, slug, createdBy: new mongoose.Types.ObjectId() }))._id);
  }
  // <role><workspace>, for example fullB has full project access and belongs to workspace b only.
  for (const [kind, permissions] of Object.entries(ROLES)) {
    const role = await Role.create({ name: kind, permissions });
    for (const org of ['a', 'b']) {
      const name = `${kind}${org.toUpperCase()}`;
      const u = await User.create({ email: `${name}@example.com`.toLowerCase(), name, password: 'Passw0rd!x', mustChangePassword: false, roleId: role._id, permissions });
      ids[name] = String(u._id);
      await OrganizationMember.create({ organization: orgs[org], user: u._id, role: 'org_member', status: 'active' });
      tokens[name] = (await createToken(ids[name], orgs[org], { name: 't' })).token;
    }
  }
  // Invited to workspace a, not an active member yet.
  const pending = await User.create({ email: 'pending@example.com', name: 'pending', password: 'Passw0rd!x', mustChangePassword: false, permissions: FULL });
  ids.pending = String(pending._id);
  await OrganizationMember.create({ organization: orgs.a, user: pending._id, role: 'org_member', status: 'invited' });
});

it('a new project adds only people of its own workspace who have full project access', async () => {
  const project = await createProject('pmA', 'APP');
  expect(await members(project)).toEqual(['fullA', 'pmA']);
});

it('giving someone full project access adds them to their own workspaces only', async () => {
  const [a, b] = [await createProject('pmA', 'APP'), await createProject('pmB', 'APP')];
  await updatePermissionOverrides(ids.plainA, { granted: FULL, revoked: [], reason: 'Cover' }, { id: ids.fullA, role: 'admin', permissions: FULL });
  expect(await members(a)).toContain('plainA');
  expect(await members(b)).not.toContain('plainA');
});

it('creating projects does not open the ones other people run', async () => {
  const project = await createProject('fullA', 'NW');
  for (const who of ['pmA', 'plainA']) {
    expect((await call(who, 'GET', `/projects/${project}`)).status).toBe(403);
    expect((await call(who, 'GET', `/projects/${project}/members`)).status).toBe(403);
    expect((await call(who, 'PATCH', `/projects/${project}`, { name: 'Mine' })).status).toBe(403);
    expect((await call(who, 'GET', '/projects')).body.data.data).toEqual([]);
  }
  expect((await call('fullB', 'GET', `/projects/${project}`)).status).toBe(404);
  expect((await call('viewerA', 'GET', `/projects/${project}`)).status).toBe(200);

  // Their own project, and one they are added to, are open to them.
  const own = await createProject('pmA', 'OWN');
  expect((await call('pmA', 'PATCH', `/projects/${own}`, { name: 'Renamed' })).status).toBe(200);
  await ProjectMember.create({ project, user: ids.pmA, permissions: ['issue.issue.read'] });
  expect((await call('pmA', 'GET', `/projects/${project}`)).status).toBe(200);
});
