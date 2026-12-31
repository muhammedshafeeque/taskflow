/**
 * The user licence (MAX_USERS) is counted one way everywhere (AUT-83): the licence endpoint the Users page reads,
 * invites and sign-up. Service accounts take no seat.
 */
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
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { usersRoutes } from './users.routes';
import { adminRoutes } from '../admin/admin.routes';
import { errorHandler } from '../../middleware/errorHandler';
import { assertUserSeatAvailable, userSeats } from './userSeats';

jest.mock('../../services/email.service', () => ({
  sendInviteEmail: jest.fn().mockResolvedValue(undefined),
  sendWorkspaceJoinInviteEmail: jest.fn().mockResolvedValue(undefined),
}));
jest.setTimeout(120_000);

const P = TASK_FLOW_PERMISSIONS;
let mongo: MongoMemoryServer;
let server: Server;
let base = '';
const id: Record<string, string> = {};
const token: Record<string, string> = {};
const savedMax = process.env.MAX_USERS;

async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token[who]}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as { message?: string; data?: any } };
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/users', usersRoutes);
  app.use('/admin', adminRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  const [adminRole, inviterRole] = await Role.create([
    { name: 'User admin', permissions: [P.AUTH.USER.LIST, P.AUTH.USER.CREATE, P.TASKFLOW.LICENSE.VIEW] },
    { name: 'Inviter', permissions: [P.AUTH.USER.LIST, P.AUTH.USER.CREATE] },
  ]);
  id.inviterRole = String(inviterRole._id);
  const org = await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() });
  for (const [name, roleId] of [['boss', adminRole._id], ['inviter', inviterRole._id]] as const) {
    const u = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false, role: 'user', roleId });
    await OrganizationMember.create({ organization: org._id, user: u._id, role: 'org_member', status: 'active' });
    id[name] = String(u._id);
    token[name] = (await createToken(id[name], String(org._id), { name: 't' })).token;
  }
  // A service account (PA / integration) never takes a seat.
  await User.create({ email: 'bot@example.com', name: 'Bot', password: null, isServiceAccount: true });
});

afterEach(() => {
  if (savedMax === undefined) delete process.env.MAX_USERS;
  else process.env.MAX_USERS = savedMax;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  await flushAuditLogs();
  await mongoose.disconnect();
  await mongo?.stop();
});

const invite = (email: string) => call('boss', 'POST', '/users/invite', { name: 'New', email, roleId: id.inviterRole });

describe('user licence (AUT-83)', () => {
  it('the licence endpoint shows people only, the same count invites use', async () => {
    process.env.MAX_USERS = '3';
    const res = await call('boss', 'GET', '/admin/license');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ userCount: 2, maxUsers: 3, plan: 'licensed', workspace: { used: 2, limit: null } });
    expect(await userSeats()).toEqual({ userCount: 2, maxUsers: 3 });
  });

  it('invites stop at the limit, with a clear message', async () => {
    process.env.MAX_USERS = '3';
    expect((await invite('third@example.com')).status).toBe(201);
    expect((await call('boss', 'GET', '/admin/license')).body.data).toMatchObject({ userCount: 3, maxUsers: 3 });
    const over = await invite('fourth@example.com');
    expect(over.status).toBe(403);
    expect(over.body.message).toMatch(/User limit reached/);
    await expect(assertUserSeatAvailable()).rejects.toMatchObject({ statusCode: 403 });
  });

  it('no limit when MAX_USERS is unset or not a positive number', async () => {
    delete process.env.MAX_USERS;
    expect((await call('boss', 'GET', '/admin/license')).body.data).toEqual({ userCount: 2, maxUsers: null, workspace: { used: 2, limit: null } });
    process.env.MAX_USERS = '0';
    await expect(assertUserSeatAvailable()).resolves.toBeUndefined();
    expect((await invite('free@example.com')).status).toBe(201);
  });

  it('only people with the licence view permission can read the licence', async () => {
    expect((await call('inviter', 'GET', '/admin/license')).status).toBe(403);
  });
});
