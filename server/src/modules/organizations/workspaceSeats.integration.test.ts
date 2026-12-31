/** AUT-349: a seat limit per workspace, counting active members and pending invitations. */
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
import { sendWorkspaceInvitationEmail } from '../../services/email.service';
import { Organization } from './organization.model';
import { OrganizationMember } from './organizationMember.model';
import { forgetWorkspaceStatus } from './workspaceStatus';
import { WORKSPACE_SEAT_MESSAGE, workspaceSeats } from '../users/userSeats';

jest.mock('../../services/email.service', () => new Proxy({}, { get: (t: Record<string, unknown>, name: string) => (name === '__esModule' ? true : name === 'then' ? undefined : ['tfEmailWrap', 'escapeHtml', 'tfCta'].includes(name) ? (s: string) => s : (t[name] ??= jest.fn().mockResolvedValue(undefined))) }));
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined), notifyUsers: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../notifications/domainNotify', () => ({ notifyUsers: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
const id: Record<string, string> = {};
const token: Record<string, string> = {};
async function call(who: string | null, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${token[who]}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } }; // eslint-disable-line @typescript-eslint/no-explicit-any
}
const lastLink = () => {
  const calls = (sendWorkspaceInvitationEmail as jest.Mock).mock.calls;
  return String(calls[calls.length - 1][2]).match(/\/join\/([A-Za-z0-9_-]+)/)![1];
};

beforeAll(async () => {
  process.env.RATE_LIMIT_DISABLED = 'true';
  delete process.env.WORKSPACE_ROLES;
  delete process.env.MAX_USERS;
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
  await mongoose.connection.dropDatabase();
  forgetWorkspaceStatus();
  for (const name of ['root', 'admin', 'dev', 'bot']) {
    id[name] = String((await User.create({ email: `${name}@co.test`, name, password: 'Passw0rd!x', mustChangePassword: false, role: name === 'root' ? 'admin' : 'user', isServiceAccount: name === 'bot' }))._id);
  }
  id.ws = String((await Organization.create({ name: 'Co', slug: 'co', createdBy: id.admin }))._id);
  id.other = String((await Organization.create({ name: 'Other', slug: 'other', createdBy: id.root }))._id);
  await OrganizationMember.create([
    { organization: id.ws, user: id.admin, role: 'org_admin' },
    { organization: id.ws, user: id.dev, role: 'org_member' },
    { organization: id.ws, user: id.bot, role: 'org_member' },
    { organization: id.ws, user: id.root, role: 'org_member' },
  ]);
  token.admin = (await createToken(id.admin, id.ws, { name: 't' })).token;
  token.root = (await createToken(id.root, id.ws, { name: 't' })).token;
});

it('only a platform admin sets it; members and pending invitations count, service accounts and other workspaces don’t', async () => {
  expect((await call('admin', 'PATCH', `/organizations/${id.ws}`, { seatLimit: 10 })).status).toBe(403);
  expect((await call('root', 'PATCH', `/organizations/${id.ws}`, { seatLimit: 4 })).status).toBe(200);
  expect(await workspaceSeats(id.ws)).toEqual({ used: 3, limit: 4 });
  // A pending invitation holds the last seat.
  expect((await call('admin', 'POST', `/organizations/${id.ws}/invitations`, { email: 'nia@co.test' })).status).toBe(201);
  expect((await call('admin', 'GET', `/organizations/${id.ws}/seats`)).body.data).toMatchObject({ used: 4, limit: 4 });
  const full = await call('admin', 'POST', `/organizations/${id.ws}/invitations`, { email: 'zed@co.test' });
  expect([full.status, full.body.message]).toEqual([403, WORKSPACE_SEAT_MESSAGE]);
  // Inviting Nia again replaces her own invitation, and she can still join on it.
  expect((await call('admin', 'POST', `/organizations/${id.ws}/invitations`, { email: 'nia@co.test' })).status).toBe(201);
  expect((await call(null, 'POST', `/workspace-invitations/${lastLink()}/sign-up`, { name: 'Nia', password: 'A-good-Passw0rd!' })).status).toBe(201);
  expect(await workspaceSeats(id.ws)).toEqual({ used: 4, limit: 4 });
  // The other workspace has its own seats.
  expect(await workspaceSeats(id.other)).toEqual({ used: 0, limit: null });
});

it('suspending frees a seat and reactivating needs one, with the same message', async () => {
  await call('root', 'PATCH', `/organizations/${id.ws}`, { seatLimit: 3 });
  expect((await call('admin', 'POST', `/organizations/${id.ws}/members/${id.dev}/suspend`)).status).toBe(200);
  expect(await workspaceSeats(id.ws)).toEqual({ used: 2, limit: 3 });
  expect((await call('admin', 'POST', `/organizations/${id.ws}/invitations`, { email: 'nia@co.test' })).status).toBe(201);
  const back = await call('admin', 'POST', `/organizations/${id.ws}/members/${id.dev}/reactivate`);
  expect([back.status, back.body.message]).toEqual([403, WORKSPACE_SEAT_MESSAGE]);
});
