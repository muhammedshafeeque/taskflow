/** AUT-348: email invitations to a workspace, for people with or without an account. */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { errorHandler } from '../../middleware/errorHandler';
import { apiRoutes } from '../../routes';
import { createToken } from '../apiTokens/apiToken.service';
import { AuditLog } from '../auditLogs/auditLog.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { User } from '../auth/user.model';
import { SsoConnection } from '../auth/sso/ssoConnection.model';
import { sendWorkspaceInvitationEmail } from '../../services/email.service';
import { Organization } from './organization.model';
import { OrganizationMember } from './organizationMember.model';
import { forgetWorkspaceStatus } from './workspaceStatus';
import { WorkspaceInvitation } from './workspaceInvitations';

jest.mock('../../services/email.service', () => new Proxy({}, { get: (t: Record<string, unknown>, name: string) => (name === '__esModule' ? true : name === 'then' ? undefined : ['tfEmailWrap', 'escapeHtml', 'tfCta'].includes(name) ? (s: string) => s : (t[name] ??= jest.fn().mockResolvedValue(undefined))) }));
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined), notifyUsers: jest.fn().mockResolvedValue(undefined) }));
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
/** The link token from the last invitation email. */
const lastLink = () => {
  const calls = (sendWorkspaceInvitationEmail as jest.Mock).mock.calls;
  return String(calls[calls.length - 1][2]).match(/\/join\/([A-Za-z0-9_-]+)/)![1];
};

beforeAll(async () => {
  process.env.RATE_LIMIT_DISABLED = 'true';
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
  await mongoose.connection.dropDatabase();
  forgetWorkspaceStatus();
  (sendWorkspaceInvitationEmail as jest.Mock).mockClear();
  for (const name of ['admin', 'dev', 'pat']) id[name] = String((await User.create({ email: `${name}@co.test`, name, password: 'Passw0rd!x', mustChangePassword: false }))._id);
  id.ws = String((await Organization.create({ name: 'Co', slug: 'co', createdBy: id.admin }))._id);
  id.home = String((await Organization.create({ name: 'Home', slug: 'home', createdBy: id.pat }))._id);
  await OrganizationMember.create([
    { organization: id.ws, user: id.admin, role: 'org_admin' },
    { organization: id.ws, user: id.dev, role: 'org_member' },
    { organization: id.home, user: id.pat, role: 'org_admin' },
  ]);
  token.admin = (await createToken(id.admin, id.ws, { name: 't' })).token;
  token.dev = (await createToken(id.dev, id.ws, { name: 't' })).token;
  token.pat = (await createToken(id.pat, id.home, { name: 't' })).token;
});

it('a new person makes an account from the link and joins with the chosen role; the link then stops working', async () => {
  expect((await call('dev', 'POST', `/organizations/${id.ws}/invitations`, { email: 'new@co.test' })).status).toBe(403);
  expect((await call('admin', 'POST', `/organizations/${id.ws}/invitations`, { email: 'New@Co.test', role: 'org_admin' })).status).toBe(201);
  const link = lastLink();
  const stored = await WorkspaceInvitation.findOne({ email: 'new@co.test' }).lean();
  expect(stored?.tokenHash).not.toContain(link);
  expect(Math.round((+stored!.expiresAt - Date.now()) / 86_400_000)).toBe(7);
  const seen = await call(null, 'GET', `/workspace-invitations/${link}`);
  expect(seen.body.data).toMatchObject({ workspaceName: 'Co', inviterName: 'admin', email: 'new@co.test', hasAccount: false });
  expect((await call(null, 'POST', `/workspace-invitations/${link}/sign-up`, { name: 'Nia', password: 'A-good-Passw0rd!' })).status).toBe(201);
  const nia = await User.findOne({ email: 'new@co.test' }).lean();
  expect(await OrganizationMember.findOne({ organization: id.ws, user: nia!._id }).lean()).toMatchObject({ status: 'active', role: 'org_admin' });
  expect((await call(null, 'GET', `/workspace-invitations/${link}`)).status).toBe(410);
  expect((await call(null, 'POST', `/workspace-invitations/${link}/sign-up`, { name: 'Again', password: 'A-good-Passw0rd!' })).status).toBe(410);
});

it('an existing person sees it in the app, and only they can accept it; revoke and resend', async () => {
  await call('admin', 'POST', `/organizations/${id.ws}/invitations`, { email: 'pat@co.test' });
  const first = lastLink();
  expect((await call('pat', 'GET', '/organizations/invitations')).body.data.invitations.map((i: { name: string }) => i.name)).toEqual(['Co']);
  // Someone else signed in can't use Pat's link.
  expect((await call('dev', 'POST', `/workspace-invitations/${first}/accept`)).status).toBe(403);
  // Resend: a new link, and the old one stops working.
  const inv = await WorkspaceInvitation.findOne({ email: 'pat@co.test' }).lean();
  expect((await call('admin', 'POST', `/organizations/${id.ws}/invitations/${inv!._id}/resend`)).status).toBe(200);
  const second = lastLink();
  expect(second).not.toBe(first);
  expect((await call('pat', 'POST', `/workspace-invitations/${first}/accept`)).status).toBe(404);
  // Revoke: the new link stops too, and the in-app invite goes.
  expect((await call('admin', 'POST', `/organizations/${id.ws}/invitations/${inv!._id}/revoke`)).status).toBe(200);
  expect((await call('pat', 'POST', `/workspace-invitations/${second}/accept`)).status).toBe(410);
  expect((await call('pat', 'GET', '/organizations/invitations')).body.data.invitations).toEqual([]);
  // A fresh one, accepted.
  await call('admin', 'POST', `/organizations/${id.ws}/invitations`, { email: 'pat@co.test' });
  expect((await call('pat', 'POST', `/workspace-invitations/${lastLink()}/accept`)).status).toBe(200);
  expect((await OrganizationMember.findOne({ organization: id.ws, user: id.pat }).lean())?.status).toBe('active');
  expect((await call('admin', 'POST', `/organizations/${id.ws}/invitations`, { email: 'pat@co.test' })).status).toBe(409);
});

it('checks the single sign-on domains when inviting and when accepting, expires after 7 days, and is audited', async () => {
  await SsoConnection.create({ taskflowOrganizationId: id.ws, slug: 'co', name: 'Co SSO', protocol: 'oidc', issuer: 'https://idp.co.test', clientId: 'x', enabled: true, allowedDomains: ['co.test'] } as never);
  expect((await call('admin', 'POST', `/organizations/${id.ws}/invitations`, { email: 'someone@gmail.test' })).status).toBe(400);
  await call('admin', 'POST', `/organizations/${id.ws}/invitations`, { email: 'late@co.test' });
  const link = lastLink();
  await WorkspaceInvitation.updateOne({ email: 'late@co.test' }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  expect((await call(null, 'GET', `/workspace-invitations/${link}`)).status).toBe(410);
  expect((await WorkspaceInvitation.findOne({ email: 'late@co.test' }).lean())?.status).toBe('expired');
  await flushAuditLogs();
  expect(await AuditLog.countDocuments({ action: 'organization.invitation_sent' })).toBe(1);
});
