/**
 * AUT-316: connecting Google or Microsoft to an existing account. From the profile while signed in; from a sign-in
 * that matched the account by email, after proving it with the password or an emailed link; removing one; all audited.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../../config/env';
import { errorHandler } from '../../middleware/errorHandler';
import { apiRoutes } from '../../routes';
import { User, AuthProvider } from './user.model';
import * as authService from './auth.service';
import { AuditLog } from '../auditLogs/auditLog.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { createToken } from '../apiTokens/apiToken.service';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { applyLink, confirmLinkEmail, connectionsOf, describePendingLink, disconnect, finishConnect, linkWithPassword, sendLinkEmail, startConnect } from './signInConnections';

const mails: Array<{ to: string; link: string }> = [];
jest.mock('../../services/email.service', () => new Proxy({}, {
  get: (t: Record<string, unknown>, name: string) =>
    name === '__esModule' ? true
      : name === 'then' ? undefined
        : name === 'sendConnectSignInEmail' ? async (to: string, p: { link: string }) => mails.push({ to, link: p.link })
          : ['tfEmailWrap', 'escapeHtml', 'tfCta'].includes(name) ? (s: string) => s : (t[name] ??= jest.fn().mockResolvedValue(undefined)),
}));
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const realFetch = global.fetch;
let idToken = '';
const googleToken = (sub: string, email: string) => `x.${Buffer.from(JSON.stringify({ sub, email, email_verified: false })).toString('base64url')}.y`;
let mongo: MongoMemoryServer;
let server: Server;
let base = '';

beforeAll(async () => {
  process.env.RATE_LIMIT_DISABLED = 'true';
  Object.assign(env, { googleClientId: 'g-app', googleClientSecret: 'g-secret' });
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/api', apiRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  global.fetch = (async (url: unknown, init?: RequestInit) => {
    if (String(url).startsWith(base)) return realFetch(url as string, init);
    return new Response(JSON.stringify({ id_token: idToken, access_token: 'a' }), { status: 200 });
  }) as never;
});
afterAll(async () => {
  global.fetch = realFetch;
  await flushAuditLogs();
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  mails.length = 0;
});

const staff = () => User.create({ email: 'dev@ours.com', name: 'Dev', password: 'Passw0rd!x', role: 'user', mustChangePassword: false });
const unverified = { provider: 'google' as const, providerId: 'g-1', email: 'dev@ours.com', name: 'Dev', emailVerified: false };
async function pendingToken(): Promise<string> {
  const err = await authService.findOrCreateOAuthUser(unverified).catch((e) => e);
  return (err as { details: { linkToken: string } }).details.linkToken;
}
const actions = async () => {
  await flushAuditLogs();
  return (await AuditLog.find({ action: /^auth\.sign_in_/ }).sort({ createdAt: 1 }).lean()).map((a) => `${a.action}:${(a.meta as { via?: string; provider?: string })?.via ?? (a.meta as { provider?: string })?.provider}`);
};

it('a sign-in that matches by email links after the right password, and wrong ones count toward the lock', async () => {
  const u = await staff();
  const token = await pendingToken();
  expect(await describePendingLink(token)).toEqual({ provider: 'google', label: 'Google', accountEmail: 'd***@ours.com', hasPassword: true });
  // The sign-in callback sends the browser to the page that asks for proof.
  const viaHttp = (await realFetch(`${base}/api/auth/link/${token}`).then((r) => r.json())) as { data: { provider: string } };
  expect(viaHttp.data.provider).toBe('google');

  await expect(linkWithPassword(token, 'nope')).rejects.toThrow('That password is not right');
  // The wrong password is recorded like one on the sign-in page.
  await flushAuditLogs();
  expect(await AuditLog.exists({ action: 'auth.login_failed', resourceId: String(u._id) })).toBeTruthy();
  expect(await linkWithPassword(token, 'Passw0rd!x')).toEqual({ linked: true, provider: 'google' });
  // The token works once, and the Google account now signs in to this account by its id.
  await expect(linkWithPassword(token, 'Passw0rd!x')).rejects.toThrow(/expired/);
  expect(String((await authService.findOrCreateOAuthUser(unverified))._id)).toBe(String(u._id));
  expect(await actions()).toEqual(['auth.sign_in_connected:password']);
});

it('or by a one-time link sent to the account’s own email', async () => {
  const u = await staff();
  const token = await pendingToken();
  expect(await sendLinkEmail(token)).toEqual({ sentTo: 'd***@ours.com' });
  expect(mails).toEqual([{ to: 'dev@ours.com', link: expect.stringContaining('/auth/link/confirm?code=') }]);
  const code = decodeURIComponent(mails[0].link.split('code=')[1]);
  expect(await confirmLinkEmail(code)).toEqual({ linked: true, provider: 'google' });
  await expect(confirmLinkEmail(code)).rejects.toThrow(/expired or was already used/);
  expect((await User.findById(u._id).lean())?.googleId).toBe('g-1');
  expect(await actions()).toEqual(['auth.sign_in_connect_email_sent:google', 'auth.sign_in_connected:email']);
});

it('an account made with Microsoft is offered the same proof for Google, instead of a refusal', async () => {
  await User.create({ email: 'ms@ours.com', name: 'Ms', password: null, provider: AuthProvider.MICROSOFT, microsoftId: 'ms-1', mustChangePassword: false });
  const err = await authService.findOrCreateOAuthUser({ provider: 'google', providerId: 'g-9', email: 'ms@ours.com', name: 'Ms', emailVerified: true }).catch((e) => e);
  expect(err.details).toMatchObject({ code: 'SSO_LINK_PROOF' });
  expect((await describePendingLink(err.details.linkToken)).hasPassword).toBe(false);
  await expect(linkWithPassword(err.details.linkToken, 'x')).rejects.toThrow(/no password/);
});

it('from the profile: connect, see it, refuse another person’s account, and remove it unless it’s the only sign-in', async () => {
  const u = await staff();
  const url = new URL(await startConnect(String(u._id), 'google'));
  expect(url.searchParams.get('redirect_uri')).toBe(`${env.apiPublicUrl}/api/auth/connections/google/callback`);
  idToken = googleToken('g-42', 'dev.personal@gmail.com');
  expect(await finishConnect('google', 'code', url.searchParams.get('state'))).toMatchObject({ ok: true });
  expect(await connectionsOf(String(u._id))).toMatchObject({ hasPassword: true, connections: [{ provider: 'google', connected: true, email: 'dev.personal@gmail.com' }, { provider: 'microsoft', connected: false }] });
  // A used or made-up state does nothing.
  expect((await finishConnect('google', 'code', url.searchParams.get('state'))).ok).toBe(false);

  // The same Google account can't be connected to a second person.
  const other = await User.create({ email: 'other@ours.com', name: 'O', password: 'Passw0rd!x', mustChangePassword: false });
  const url2 = new URL(await startConnect(String(other._id), 'google'));
  expect(await finishConnect('google', 'code', url2.searchParams.get('state'))).toMatchObject({ ok: false, message: expect.stringMatching(/already connected to another account/) });

  // The callback sends the browser back to the profile with the result.
  const url3 = new URL(await startConnect(String(other._id), 'google'));
  idToken = googleToken('g-77', 'o@gmail.com');
  const back = await realFetch(`${base}/api/auth/connections/google/callback?code=c&state=${url3.searchParams.get('state')}`, { redirect: 'manual' });
  expect(back.headers.get('location')).toMatch(/\/profile\?connection=connected/);

  await disconnect(String(u._id), 'google');
  expect((await User.findById(u._id).lean())?.googleId).toBeFalsy();
  // With no password and no other sign-in, the last one stays.
  const ssoOnly = await User.create({ email: 'only@ours.com', name: 'Only', password: null, mustChangePassword: false });
  await applyLink(String(ssoOnly._id), { provider: 'google', providerId: 'g-5', email: 'only@gmail.com' }, 'profile');
  await expect(disconnect(String(ssoOnly._id), 'google')).rejects.toThrow(/only way you sign in/);
  expect(await actions()).toEqual(['auth.sign_in_connected:profile', 'auth.sign_in_connected:profile', 'auth.sign_in_disconnected:google', 'auth.sign_in_connected:profile']);
});

it('the profile routes need a signed-in person', async () => {
  const u = await staff();
  const org = await Organization.create({ name: 'Co', slug: 'co', createdBy: u._id });
  await OrganizationMember.create({ organization: org._id, user: u._id, role: 'org_admin' });
  expect((await realFetch(`${base}/api/auth/connections`)).status).toBe(401);
  const { token } = await createToken(String(u._id), String(org._id), { name: 't' });
  const list = (await realFetch(`${base}/api/auth/connections`, { headers: { Authorization: `Bearer ${token}` } }).then((r) => r.json())) as { data: { connections: Array<{ provider: string }> } };
  expect(list.data.connections.map((c: { provider: string }) => c.provider)).toEqual(['google', 'microsoft']);
});
