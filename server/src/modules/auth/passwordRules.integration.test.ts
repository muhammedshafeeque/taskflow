/**
 * AUT-175: password rules for staff and portal users: length, character kinds, breached passwords, no reuse, expiry.
 * AUT-174: the permission debug endpoint needs the right to read users and roles, and only finds people of the
 * caller's workspace.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { apiRoutes } from '../../routes';
import { errorHandler } from '../../middleware/errorHandler';
import { User } from './user.model';
import { Role } from '../roles/role.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { CustomerUser } from '../customer-portal/customer-user/customerUser.model';
import { forgetAccessRules } from './accessProfile';
import * as authService from './auth.service';
import { passwordProblems, setBreachChecker, DEFAULT_PASSWORD_RULES, passwordExpired } from './passwordPolicy';
import { updatePlatformSettings, getPlatformSettings } from '../platformSettings/platformSettings.service';
import { changePassword as portalChangePassword } from '../customer-portal/customer-user/customerUser.service';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

const admin = { id: '', permissions: [] } as never;
let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let userId = '';
const OLD = 'Correct-Horse-1';

async function call(method: string, path: string, body?: unknown, token?: string) {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any; details?: any } };
}
const tokenFor = async (id: string) => (await authService.completeTaskflowLogin(id)).tokens.accessToken;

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
  setBreachChecker(null);
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  forgetAccessRules();
  setBreachChecker(null);
  await mongoose.connection.dropDatabase();
  await updatePlatformSettings({ passwordRules: { ...DEFAULT_PASSWORD_RULES } }, admin);
  const u = await User.create({ email: 'ana@example.com', name: 'Ana Silva', password: OLD, mustChangePassword: false, role: 'user' });
  userId = String(u._id);
});

describe('password rules (AUT-175)', () => {
  it('explains each broken rule', () => {
    const rules = { ...DEFAULT_PASSWORD_RULES, require: ['upper', 'digit', 'symbol'] as never };
    expect(passwordProblems('short', rules)).toEqual(['Use at least 12 characters', 'Include a capital letter, a number and a symbol']);
    expect(passwordProblems('aaaaaaaaaaaaaa', DEFAULT_PASSWORD_RULES)).toEqual(["Don't repeat one character"]);
    expect(passwordProblems('ana-is-my-password', DEFAULT_PASSWORD_RULES, { email: 'ana.silva@example.com', name: 'Ana Silva' })).toEqual([]);
    expect(passwordProblems('silva-the-builder', DEFAULT_PASSWORD_RULES, { email: 'ana.silva@example.com' })).toEqual([]);
    expect(passwordProblems('my-ana.silva-pass', DEFAULT_PASSWORD_RULES, { email: 'ana.silva@example.com' })).toEqual(["Don't use your email address in it"]);
    expect(passwordProblems('x'.repeat(30) + 'é'.repeat(30), DEFAULT_PASSWORD_RULES)[0]).toMatch(/at most 72/);
    expect(passwordExpired(new Date(Date.now() - 91 * 86_400_000), { ...DEFAULT_PASSWORD_RULES, maxAgeDays: 90 })).toBe(true);
    expect(passwordExpired(new Date(), { ...DEFAULT_PASSWORD_RULES, maxAgeDays: 0 })).toBe(false);
  });

  it('keeps the rules in settings and refuses values out of range', async () => {
    await updatePlatformSettings({ passwordRules: { minLength: 16, require: ['upper', 'symbol'] } }, admin);
    expect((await getPlatformSettings()).passwordRules).toEqual({ minLength: 16, require: ['upper', 'symbol'], checkBreached: true, history: 5, maxAgeDays: 0 });
    await expect(updatePlatformSettings({ passwordRules: { minLength: 4 } }, admin)).rejects.toThrow(/Minimum length must be a whole number from 8/);
    await expect(updatePlatformSettings({ passwordRules: { history: 99 } }, admin)).rejects.toThrow(/Passwords remembered/);
    const pub = await call('GET', '/auth/public-config');
    expect(pub.body.data.passwordRules).toEqual({ minLength: 16, require: ['upper', 'symbol'], checkBreached: true, history: 5 });
  });

  it('applies to changing, setting, resetting and signing up, and says what is wrong', async () => {
    const token = await tokenFor(userId);
    const short = await call('PATCH', '/auth/me/password', { currentPassword: OLD, newPassword: 'short1' }, token);
    expect(short.status).toBe(400);
    expect(short.body.message).toBe('Use at least 12 characters.');

    // The breached-password check sends only part of a hash; here a stand-in answers.
    setBreachChecker(async (p) => (p === 'password1234567' ? 3_000_000 : 0));
    const breached = await call('PATCH', '/auth/me/password', { currentPassword: OLD, newPassword: 'password1234567' }, token);
    expect(breached.body.message).toMatch(/appeared in a data breach/);

    const ok = await call('PATCH', '/auth/me/password', { currentPassword: OLD, newPassword: 'Second-Horse-22' }, token);
    expect(ok.status).toBe(200);
    const saved = await User.findById(userId).select('+passwordHistory').lean();
    expect(saved!.passwordHistory).toHaveLength(1);
    expect(await bcrypt.compare(OLD, saved!.passwordHistory![0])).toBe(true);
    expect(saved!.passwordChangedAt).toBeInstanceOf(Date);

    // Neither the current password nor the one before it can be chosen again.
    await expect(authService.changePassword(userId, 'Second-Horse-22', 'Second-Horse-22')).rejects.toThrow(/haven't used/);
    await expect(authService.changePassword(userId, 'Second-Horse-22', OLD)).rejects.toThrow(/haven't used in your last 5/);

    // Reset by emailed link follows the same rules.
    await User.updateOne({ _id: userId }, { $set: { passwordResetToken: crypto.createHash('sha256').update('tok').digest('hex'), passwordResetExpires: new Date(Date.now() + 60_000) } });
    await expect(authService.resetPassword('tok', OLD)).rejects.toThrow(/haven't used/);
    await authService.resetPassword('tok', 'Third-Horse-333');

    // With history off, an old password may be used again; the list is emptied on the next change.
    await updatePlatformSettings({ passwordRules: { history: 0 } }, admin);
    await authService.changePassword(userId, 'Third-Horse-333', OLD);
    expect((await User.findById(userId).select('+passwordHistory').lean())!.passwordHistory).toEqual([]);
  });

  it('asks for a new password at sign-in once it has expired', async () => {
    await updatePlatformSettings({ passwordRules: { maxAgeDays: 30 } }, admin);
    await User.updateOne({ _id: userId }, { $set: { passwordChangedAt: new Date(Date.now() - 40 * 86_400_000) } });
    await authService.login({ email: 'ana@example.com', password: OLD } as never);
    expect((await User.findById(userId).lean())!.mustChangePassword).toBe(true);
    await authService.changePassword(userId, OLD, 'Fresh-Horse-4444');
    expect((await User.findById(userId).lean())!.mustChangePassword).toBe(false);
  });

  it('applies to portal users', async () => {
    const hash = await bcrypt.hash(OLD, 10);
    const c = await CustomerUser.create({ customerOrgId: new mongoose.Types.ObjectId(), name: 'Cleo', email: 'cleo@client.com', password: hash, roleId: new mongoose.Types.ObjectId(), status: 'active', mustChangePassword: false });
    await expect(portalChangePassword(String(c._id), OLD, 'tiny')).rejects.toThrow(/at least 12/);
    await expect(portalChangePassword(String(c._id), OLD, OLD)).rejects.toThrow(/haven't used/);
    await portalChangePassword(String(c._id), OLD, 'Portal-Horse-55');
    const saved = await CustomerUser.findById(c._id).select('+passwordHistory').lean();
    expect(saved!.passwordHistory).toHaveLength(1);
    expect(saved!.passwordChangedAt).toBeInstanceOf(Date);
  });
});

describe('permission debug endpoint (AUT-174)', () => {
  it('needs the right to read users and roles, and stays in the workspace', async () => {
    const org = await Organization.create({ name: 'A', slug: 'a', createdBy: userId });
    const other = await Organization.create({ name: 'B', slug: 'b', createdBy: userId });
    const reader = await Role.create({ name: 'Access reader', permissions: ['auth.user.read', 'auth.role.read'] });
    const viewer = await User.create({ email: 'vic@example.com', name: 'Vic', password: OLD, role: 'user', roleId: reader._id, mustChangePassword: false });
    const outsider = await User.create({ email: 'bo@example.com', name: 'Bo', password: OLD, role: 'user', mustChangePassword: false });
    for (const [u, o] of [[viewer, org], [{ _id: userId }, org], [outsider, other]] as const) {
      await OrganizationMember.create({ organization: o._id, user: u._id, role: 'org_member', status: 'active' });
    }
    const token = await tokenFor(String(viewer._id));
    const mine = await call('GET', `/auth/debug-permissions/${userId}`, undefined, token);
    expect(mine.status).toBe(200);
    expect(mine.body.data).toMatchObject({ userId, role: 'user' });
    expect(Array.isArray(mine.body.data.effectivePermissions)).toBe(true);

    // Someone in another workspace is not found, the same as an unknown id.
    const theirs = await call('GET', `/auth/debug-permissions/${String(outsider._id)}`, undefined, token);
    expect(theirs.status).toBe(404);
    expect((await call('GET', `/auth/debug-permissions/${new mongoose.Types.ObjectId()}`, undefined, token)).status).toBe(404);

    // Without a role that gives those rights, the endpoint is refused.
    const plain = await User.create({ email: 'pat@example.com', name: 'Pat', password: OLD, role: 'user', mustChangePassword: false });
    await OrganizationMember.create({ organization: org._id, user: plain._id, role: 'org_member', status: 'active' });
    expect((await call('GET', `/auth/debug-permissions/${userId}`, undefined, await tokenFor(String(plain._id)))).status).toBe(403);
  });
});
