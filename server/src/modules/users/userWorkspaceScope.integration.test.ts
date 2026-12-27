import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { User } from '../auth/user.model';
import { Role } from '../roles/role.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { createToken } from '../apiTokens/apiToken.service';
import { usersRoutes } from './users.routes';
import { errorHandler } from '../../middleware/errorHandler';

jest.mock('../../services/email.service', () => ({
  sendInviteEmail: jest.fn().mockResolvedValue(undefined),
  sendWorkspaceJoinInviteEmail: jest.fn().mockResolvedValue(undefined),
}));
jest.setTimeout(120_000);

// AUT-225: the single-user routes only reach people in the active workspace.
const MANAGER = ['auth.user.list', 'auth.user.read', 'auth.user.update', 'auth.role.manage_all', 'taskflow.crm.lead.list'];

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
const id: Record<string, string> = {};
let mgrToken = '';

async function call(method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${mgrToken}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as { data?: { email?: string } } };
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/users', usersRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  const role = await Role.create({ name: 'Manager', permissions: MANAGER });
  const [a, b] = await Organization.create([
    { name: 'A', slug: 'a', createdBy: new mongoose.Types.ObjectId() },
    { name: 'B', slug: 'b', createdBy: new mongoose.Types.ObjectId() },
  ]);
  const mk = async (name: string, orgs: Array<{ org: mongoose.Types.ObjectId; status?: string }>) => {
    const u = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false, role: 'user', roleId: role._id });
    for (const m of orgs) await OrganizationMember.create({ organization: m.org, user: u._id, role: 'org_member', status: m.status ?? 'active' });
    id[name] = String(u._id);
  };
  await mk('mgr', [{ org: a._id }]);
  await mk('colleague', [{ org: a._id }]);
  await mk('outsider', [{ org: b._id }]);
  await mk('invitee', [{ org: a._id, status: 'invited' }, { org: b._id }]);
  mgrToken = (await createToken(id.mgr, String(a._id), { name: 't' })).token;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  await flushAuditLogs();
  await mongoose.disconnect();
  await mongo.stop();
});

describe('user by id is limited to the active workspace', () => {
  it('still reads and edits people in the workspace', async () => {
    const read = await call('GET', `/users/${id.colleague}`);
    expect(read.status).toBe(200);
    expect(read.body.data?.email).toBe('colleague@example.com');
    expect((await call('PATCH', `/users/${id.colleague}`, { name: 'Col' })).status).toBe(200);
  });

  it.each(['outsider', 'invitee'])('answers 404 for %s on every /:id route and changes nothing', async (who) => {
    const before = await User.findById(id[who]).lean();
    expect((await call('GET', `/users/${id[who]}`)).status).toBe(404);
    expect((await call('PATCH', `/users/${id[who]}`, { name: 'Changed', enabled: false })).status).toBe(404);
    expect(
      (await call('PATCH', `/users/${id[who]}/permissions`, { granted: ['taskflow.crm.lead.list'], revoked: [], reason: 'Cover' })).status
    ).toBe(404);
    expect((await call('POST', `/users/${id[who]}/reset-two-factor`)).status).toBe(404);
    const after = await User.findById(id[who]).lean();
    expect(after?.name).toBe(before?.name);
    expect(after?.enabled).toBe(before?.enabled);
    expect(JSON.stringify(after?.permissionOverrides ?? null)).toBe(JSON.stringify(before?.permissionOverrides ?? null));
  });

  it('answers 404 for an id that is not a valid id', async () => {
    expect((await call('GET', '/users/not-an-id')).status).toBe(404);
  });
});
