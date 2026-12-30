/** AUT-76: sign-in sessions stay alive while used, end after the idle timeout, and don't end each other. */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { apiRoutes } from '../../routes';
import { errorHandler } from '../../middleware/errorHandler';
import { env } from '../../config/env';
import { User } from './user.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { forgetAccessRules } from './accessProfile';
import { AuthSession } from './authSession.model';
import { REFRESH_GRACE_MS } from './authSession.service';
import * as authService from './auth.service';
import { updatePlatformSettings, getPlatformSettings } from '../platformSettings/platformSettings.service';
import { hotp } from '../../services/totp';
import { AuditLog } from '../auditLogs/auditLog.model';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let userId = '';
let orgId = '';
let org2Id = '';

async function post(path: string, body: unknown, token?: string) {
  const res = await fetch(`${base}/api${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}
async function patch(path: string, body: unknown, token?: string) {
  const res = await fetch(`${base}/api${path}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}
const refresh = (refreshToken: string) => post('/auth/refresh', { refreshToken });
const signIn = async () => (await authService.completeTaskflowLogin(userId)).tokens;
const sidOf = (token: string) => (jwt.decode(token) as { sid?: string }).sid;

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
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  forgetAccessRules();
  await mongoose.connection.dropDatabase();
  await updatePlatformSettings({ sessionIdleHours: 24 }, { id: '', permissions: [] } as never).catch(() => undefined);
  const u = await User.create({ email: 'ana@example.com', name: 'Ana', password: 'Passw0rd!x', mustChangePassword: false, role: 'user' });
  userId = String(u._id);
  for (const slug of ['co', 'co2']) {
    const org = await Organization.create({ name: slug, slug, createdBy: u._id });
    await OrganizationMember.create({ organization: org._id, user: u._id, role: 'org_member', status: 'active' });
    if (slug === 'co') orgId = String(org._id);
    else org2Id = String(org._id);
  }
});

describe('sign-in sessions (AUT-76)', () => {
  it('keeps the session going: each refresh gives new tokens and moves the idle deadline', async () => {
    const t = await signIn();
    expect(t.sessionIdleMinutes).toBe(24 * 60);
    const sid = sidOf(t.refreshToken)!;
    const before = (await AuthSession.findById(sid).lean())!.expiresAt.getTime();
    const r = await refresh(t.refreshToken);
    expect(r.status).toBe(200);
    expect(sidOf(r.body.data.tokens.refreshToken)).toBe(sid);
    expect(sidOf(r.body.data.tokens.accessToken)).toBe(sid);
    expect((await AuthSession.findById(sid).lean())!.expiresAt.getTime()).toBeGreaterThanOrEqual(before);
    expect((await refresh(r.body.data.tokens.refreshToken)).status).toBe(200);
  });

  it('signing in somewhere else does not end the first session', async () => {
    const laptop = await signIn();
    const phone = await signIn();
    expect(sidOf(laptop.refreshToken)).not.toBe(sidOf(phone.refreshToken));
    expect((await refresh(laptop.refreshToken)).status).toBe(200);
    expect((await refresh(phone.refreshToken)).status).toBe(200);
  });

  it('two tabs refreshing with the same token both stay signed in', async () => {
    const t = await signIn();
    const [a, b] = await Promise.all([refresh(t.refreshToken), refresh(t.refreshToken)]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect((await refresh(b.body.data.tokens.refreshToken)).status).toBe(200);
  });

  it('a replaced token stops working after the grace period', async () => {
    const t = await signIn();
    expect((await refresh(t.refreshToken)).status).toBe(200);
    await AuthSession.updateOne({}, { $set: { prevJtiUntil: new Date(Date.now() - 1000) } });
    expect(REFRESH_GRACE_MS).toBeGreaterThan(0);
    expect((await refresh(t.refreshToken)).status).toBe(401);
  });

  it('ends after the idle timeout', async () => {
    const t = await signIn();
    await AuthSession.updateOne({}, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    const r = await refresh(t.refreshToken);
    expect(r.status).toBe(401);
    expect(r.body.message).toMatch(/session has ended/i);
  });

  it('uses the idle timeout set in preferences', async () => {
    await updatePlatformSettings({ sessionIdleHours: 2 }, { id: '', permissions: [] } as never);
    const t = await signIn();
    expect(t.sessionIdleMinutes).toBe(120);
    const s = (await AuthSession.findOne({}).lean())!;
    const hours = (s.expiresAt.getTime() - s.lastActiveAt.getTime()) / 3600_000;
    expect(Math.round(hours)).toBe(2);
    await expect(updatePlatformSettings({ sessionIdleHours: 0 }, { id: '', permissions: [] } as never)).rejects.toThrow(/whole number of hours/);
    expect((await getPlatformSettings()).sessionIdleHours).toBe(2);
  });

  it('signing out ends only that session', async () => {
    const laptop = await signIn();
    const phone = await signIn();
    expect((await post('/auth/logout', { refreshToken: laptop.refreshToken })).status).toBe(200);
    expect((await refresh(laptop.refreshToken)).status).toBe(401);
    expect((await refresh(phone.refreshToken)).status).toBe(200);
    // Signing out with a broken or missing token is harmless.
    expect((await post('/auth/logout', { refreshToken: 'nope' })).status).toBe(200);
    expect((await post('/auth/logout', {})).status).toBe(200);
  });

  it('a password reset signs out every session', async () => {
    const laptop = await signIn();
    const phone = await signIn();
    const hash = crypto.createHash('sha256').update('reset-1').digest('hex');
    await User.updateOne({ _id: userId }, { $set: { passwordResetToken: hash, passwordResetExpires: new Date(Date.now() + 60_000) } });
    const was = env.isEmailPasswordAuthEnabled;
    (env as { isEmailPasswordAuthEnabled: boolean }).isEmailPasswordAuthEnabled = true;
    try {
      await authService.resetPassword('reset-1', 'N3w-Passw0rd!x');
    } finally {
      (env as { isEmailPasswordAuthEnabled: boolean }).isEmailPasswordAuthEnabled = was;
    }
    expect((await refresh(laptop.refreshToken)).status).toBe(401);
    expect((await refresh(phone.refreshToken)).status).toBe(401);
  });

  it('switching workspace stays in the same session', async () => {
    const t = await signIn();
    const sid = sidOf(t.accessToken);
    const sw = await post(`/organizations/${org2Id}/switch`, {}, t.accessToken);
    expect(sw.status).toBe(200);
    expect(sidOf(sw.body.data.tokens.refreshToken)).toBe(sid);
    expect(await AuthSession.countDocuments({})).toBe(1);
    expect(orgId).toBeTruthy();
  });

  it('accepts a refresh token from before sessions once and moves it into a session', async () => {
    const jti = 'legacy-jti';
    await User.updateOne({ _id: userId }, { $set: { refreshTokenJti: jti } });
    const legacy = jwt.sign({ sub: userId, userType: 'taskflow', type: 'refresh', jti }, env.jwtRefreshSecret, { expiresIn: '30d' });
    const r = await refresh(legacy);
    expect(r.status).toBe(200);
    expect(sidOf(r.body.data.tokens.refreshToken)).toBeTruthy();
    const stale = jwt.sign({ sub: userId, userType: 'taskflow', type: 'refresh', jti: 'older' }, env.jwtRefreshSecret, { expiresIn: '30d' });
    expect((await refresh(stale)).status).toBe(401);
  });

  it('refresh has its own rate limit per session, not per office IP', async () => {
    const tokens = await Promise.all(Array.from({ length: 12 }, () => signIn()));
    // Twelve people behind one IP refresh at once: the login limit (10/min per IP) used to refuse some.
    const results = await Promise.all(tokens.map((t) => refresh(t.refreshToken)));
    expect(results.every((r) => r.status === 200)).toBe(true);
  });
});

describe('password and two-factor changes sign out the other sessions (AUT-171)', () => {
  let was: boolean;
  beforeEach(() => {
    was = env.isEmailPasswordAuthEnabled;
    (env as { isEmailPasswordAuthEnabled: boolean }).isEmailPasswordAuthEnabled = true;
  });
  afterEach(() => {
    (env as { isEmailPasswordAuthEnabled: boolean }).isEmailPasswordAuthEnabled = was;
  });
  const totpNow = (secret: string) => hotp(secret, Math.floor(Date.now() / 1000 / 30));
  const auditOf = async (action: string) => {
    for (let i = 0; i < 20; i++) {
      const row = await AuditLog.findOne({ action }).lean();
      if (row) return row as { meta?: { signedOutSessions?: number } };
      await new Promise((r) => setTimeout(r, 50));
    }
    return null;
  };

  it('changing the password keeps this device and signs out the others', async () => {
    const laptop = await signIn();
    const phone = await signIn();
    const tablet = await signIn();
    const r = await patch('/auth/me/password', { currentPassword: 'Passw0rd!x', newPassword: 'N3w-Passw0rd!x' }, laptop.accessToken);
    expect(r.status).toBe(200);
    expect(r.body.data.signedOutSessions).toBe(2);
    expect((await refresh(phone.refreshToken)).status).toBe(401);
    expect((await refresh(tablet.refreshToken)).status).toBe(401);
    expect((await refresh(laptop.refreshToken)).status).toBe(200);
    expect((await auditOf('auth.password_changed'))?.meta?.signedOutSessions).toBe(2);
  });

  it('a wrong current password changes nothing and signs no one out', async () => {
    const laptop = await signIn();
    const phone = await signIn();
    const r = await patch('/auth/me/password', { currentPassword: 'wrong-one', newPassword: 'N3w-Passw0rd!x' }, laptop.accessToken);
    expect(r.status).toBe(401);
    expect((await refresh(phone.refreshToken)).status).toBe(200);
  });

  it('setting a password signs out the other sessions', async () => {
    await User.updateOne({ _id: userId }, { $unset: { password: 1 } });
    const laptop = await signIn();
    const phone = await signIn();
    const r = await post('/auth/set-password', { newPassword: 'N3w-Passw0rd!x' }, laptop.accessToken);
    expect(r.status).toBe(200);
    expect(r.body.data.signedOutSessions).toBe(1);
    expect((await refresh(phone.refreshToken)).status).toBe(401);
    expect((await refresh(laptop.refreshToken)).status).toBe(200);
  });

  it('turning two-factor on and off each sign out the other sessions', async () => {
    const laptop = await signIn();
    const phone = await signIn();
    const setup = await post('/auth/2fa/setup', {}, laptop.accessToken);
    expect(setup.status).toBe(200);
    const on = await post('/auth/2fa/confirm', { code: totpNow(setup.body.data.secret) }, laptop.accessToken);
    expect(on.status).toBe(200);
    expect(on.body.data.signedOutSessions).toBe(1);
    expect((await refresh(phone.refreshToken)).status).toBe(401);

    const desk = await signIn();
    const off = await post('/auth/2fa/disable', { code: on.body.data.recoveryCodes[0] }, laptop.accessToken);
    expect(off.status).toBe(200);
    expect(off.body.data.signedOutSessions).toBe(1);
    expect((await refresh(desk.refreshToken)).status).toBe(401);
    expect((await refresh(laptop.refreshToken)).status).toBe(200);
    expect(await auditOf('auth.two_factor.enabled')).not.toBeNull();
    expect(await auditOf('auth.two_factor.disabled')).not.toBeNull();
  });

  it('an admin resetting someone else\'s two-factor signs out all their sessions', async () => {
    const usersService = await import('../users/users.service');
    const laptop = await signIn();
    const phone = await signIn();
    await User.updateOne({ _id: userId }, { $set: { twoFactorEnabled: true } });
    const admin = await User.create({ email: 'root@example.com', name: 'Root', password: 'Passw0rd!x', role: 'admin', mustChangePassword: false });
    const r = await usersService.resetTwoFactor(userId, { id: String(admin._id), role: 'admin', permissions: [] });
    expect(r.signedOutSessions).toBe(2);
    expect((await refresh(laptop.refreshToken)).status).toBe(401);
    expect((await refresh(phone.refreshToken)).status).toBe(401);
  });
});

describe('access tokens of ended sessions (AUT-319)', () => {
  const me = async (token: string) => (await fetch(`${base}/api/auth/me`, { headers: { Authorization: `Bearer ${token}` } })).status;

  it('refuses an access token once its session is signed out or ended, at once', async () => {
    const laptop = await signIn();
    const phone = await signIn();
    expect(await me(phone.accessToken)).toBe(200);
    // Signing out the phone stops its access token now, not in an hour.
    expect((await post('/auth/logout', { refreshToken: phone.refreshToken })).status).toBe(200);
    expect(await me(phone.accessToken)).toBe(401);
    expect(await me(laptop.accessToken)).toBe(200);
    // A password change ends the other sessions, laptop's included, and keeps the one that changed it.
    const desk = await signIn();
    const sessions = await import('./authSession.service');
    await sessions.revokeAllSessions(userId, sidOf(desk.accessToken));
    expect(await me(laptop.accessToken)).toBe(401);
    expect(await me(desk.accessToken)).toBe(200);
  });

  it('sees a session ended on another server within the cache time, and an expired one', async () => {
    const { clearSessionLivenessCache, isSessionLive, LIVE_CACHE_MS } = await import('./sessionLiveness');
    const t = await signIn();
    const sid = sidOf(t.accessToken)!;
    expect(await me(t.accessToken)).toBe(200);
    // Another server ends it: written straight to the database, so this one only sees it once its cache runs out.
    await AuthSession.updateOne({ _id: sid }, { $set: { revokedAt: new Date() } });
    expect(await isSessionLive(sid, userId, Date.now() + LIVE_CACHE_MS + 1)).toBe(false);
    clearSessionLivenessCache();
    expect(await me(t.accessToken)).toBe(401);

    const old = await signIn();
    await AuthSession.updateOne({ _id: sidOf(old.accessToken) }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    clearSessionLivenessCache();
    expect(await me(old.accessToken)).toBe(401);
    // Someone else's session id in a token is refused too.
    expect(await isSessionLive(sidOf(old.accessToken)!, String(new mongoose.Types.ObjectId()))).toBe(false);
  });

  it('lets through a token from before sessions (no session id) until it expires', async () => {
    const legacy = jwt.sign({ sub: userId, userType: 'taskflow', type: 'access' }, env.jwtSecret, { expiresIn: '1h' });
    expect(await me(legacy)).toBe(200);
  });
});
