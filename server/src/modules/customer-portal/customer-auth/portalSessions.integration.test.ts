/**
 * AUT-320: a portal user's password change signs out their other sessions and keeps this one; a reset signs out all
 * of them and ends a pause; and portal sign-in pauses after repeated wrong passwords, like staff sign-in (AUT-172).
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { apiRoutes } from '../../../routes';
import { errorHandler } from '../../../middleware/errorHandler';
import { env } from '../../../config/env';
import * as authService from '../../auth/auth.service';
import { CustomerOrg } from '../customer-org/customerOrg.model';
import { CustomerUser } from '../customer-user/customerUser.model';
import { updatePlatformSettings } from '../../platformSettings/platformSettings.service';
import { AuditLog } from '../../auditLogs/auditLog.model';
import { RateLimitCounter } from '../../../middleware/rateLimitCounter.model';
import { sendAccountLockedEmail } from '../../../services/email.service';

jest.mock('../../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../../services/email.service', () => ({
  ...jest.requireActual('../../../services/email.service'),
  sendAccountLockedEmail: jest.fn().mockResolvedValue(undefined),
}));
jest.setTimeout(180_000);

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let cleoId = '';
let wasPasswordAuth: boolean;
const PASSWORD = 'Passw0rd!x-portal';
const admin = { id: new mongoose.Types.ObjectId().toString(), permissions: [] } as never;

const login = (password = PASSWORD) => authService.login({ email: 'cleo@client.com', password } as never);
async function loginStatus(password: string): Promise<number> {
  try {
    await login(password);
    return 200;
  } catch (err) {
    return (err as { statusCode?: number }).statusCode ?? 500;
  }
}
async function call(method: string, path: string, body?: unknown, token?: string) {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}
const refresh = (refreshToken: string) => call('POST', '/auth/refresh', { refreshToken });
const me = (token: string) => call('GET', '/customer/auth/me', undefined, token);

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  wasPasswordAuth = env.isEmailPasswordAuthEnabled;
  (env as { isEmailPasswordAuthEnabled: boolean }).isEmailPasswordAuthEnabled = true;
  const app = express();
  app.use(express.json());
  app.use('/api', apiRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  (env as { isEmailPasswordAuthEnabled: boolean }).isEmailPasswordAuthEnabled = wasPasswordAuth;
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  await RateLimitCounter.syncIndexes();
  (sendAccountLockedEmail as jest.Mock).mockClear();
  await updatePlatformSettings({ loginLockoutAttempts: 3, loginLockoutMinutes: 15 }, admin);
  const org = await CustomerOrg.create({ name: 'Client', slug: 'client', contactEmail: 'ops@client.com', createdBy: new mongoose.Types.ObjectId() });
  const cleo = await CustomerUser.create({ customerOrgId: org._id, name: 'Cleo', email: 'cleo@client.com', password: await bcrypt.hash(PASSWORD, 4), roleId: new mongoose.Types.ObjectId(), status: 'active', mustChangePassword: false, isOrgAdmin: true });
  cleoId = String(cleo._id);
});

describe('portal sessions after a password change or reset', () => {
  it('a password change signs out the other sessions and keeps this one', async () => {
    const laptop = (await login()).tokens;
    const phone = (await login()).tokens;
    expect((await me(phone.accessToken)).status).toBe(200);
    const r = await call('PATCH', '/customer/auth/change-password', { currentPassword: PASSWORD, newPassword: 'An0ther-Str0ng-pass!' }, laptop.accessToken);
    expect(r.status).toBe(200);
    expect(r.body.data.signedOutSessions).toBe(1);
    expect((await refresh(phone.refreshToken)).status).toBe(401);
    expect((await me(phone.accessToken)).status).toBe(401);
    expect((await me(laptop.accessToken)).status).toBe(200);
    expect((await refresh(laptop.refreshToken)).status).toBe(200);
  });

  it('a password reset signs out every session and ends a pause', async () => {
    const laptop = (await login()).tokens;
    for (let i = 0; i < 3; i++) await loginStatus('wrong-password');
    expect(await loginStatus(PASSWORD)).toBe(429);
    const token = crypto.randomBytes(16).toString('hex');
    await CustomerUser.updateOne({ _id: cleoId }, { $set: { passwordResetToken: crypto.createHash('sha256').update(token).digest('hex'), passwordResetExpires: new Date(Date.now() + 3600_000) } });
    const r = await call('POST', '/customer/auth/reset-password', { token, newPassword: 'Reset-Str0ng-pass!' });
    expect(r.status).toBe(200);
    expect((await refresh(laptop.refreshToken)).status).toBe(401);
    expect((await me(laptop.accessToken)).status).toBe(401);
    expect(await loginStatus('Reset-Str0ng-pass!')).toBe(200);
  });
});

describe('portal sign-in pauses after wrong passwords', () => {
  it('pauses at the limit, refuses even the right password, emails once and audits', async () => {
    expect(await loginStatus('wrong-1')).toBe(401);
    expect(await loginStatus('wrong-2')).toBe(401);
    expect(await loginStatus('wrong-3')).toBe(429);
    expect(await loginStatus(PASSWORD)).toBe(429);
    expect(sendAccountLockedEmail).toHaveBeenCalledTimes(1);
    expect((sendAccountLockedEmail as jest.Mock).mock.calls[0][0]).toBe('cleo@client.com');
    for (let i = 0; i < 40 && !(await AuditLog.exists({ action: 'auth.account_locked', resourceId: cleoId })); i++) await new Promise((r) => setTimeout(r, 25));
    expect(await AuditLog.exists({ action: 'auth.account_locked', resourceType: 'customer_user', resourceId: cleoId })).toBeTruthy();
    // The pause ends by itself.
    await CustomerUser.updateOne({ _id: cleoId }, { $set: { lockedUntil: new Date(Date.now() - 1000) } });
    expect(await loginStatus(PASSWORD)).toBe(200);
  });

  it('a right password clears the count, and a limit of 0 never pauses', async () => {
    expect(await loginStatus('wrong-1')).toBe(401);
    expect(await loginStatus('wrong-2')).toBe(401);
    expect(await loginStatus(PASSWORD)).toBe(200);
    expect(await loginStatus('wrong-3')).toBe(401);
    expect(await loginStatus('wrong-4')).toBe(401);
    expect(await loginStatus(PASSWORD)).toBe(200);
    await updatePlatformSettings({ loginLockoutAttempts: 0 }, admin);
    for (let i = 0; i < 5; i++) expect(await loginStatus(`wrong-${i}`)).toBe(401);
    expect(await loginStatus(PASSWORD)).toBe(200);
  });
});
