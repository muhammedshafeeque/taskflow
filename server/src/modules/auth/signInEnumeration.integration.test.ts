/**
 * AUT-173: until the password matches, sign-in gives every failure the same answer and does the same bcrypt work, so
 * it can't be used to find out who has an account, whose account is off, or who uses single sign-on.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { apiRoutes } from '../../routes';
import { errorHandler } from '../../middleware/errorHandler';
import { User } from './user.model';
import { CustomerUser } from '../customer-portal/customer-user/customerUser.model';
import { CustomerOrg } from '../customer-portal/customer-org/customerOrg.model';
import { AuditLog } from '../auditLogs/auditLog.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { INVALID_SIGN_IN, passwordMatches } from './auth.service';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

const PASSWORD = 'Correct-Horse-1';
let mongo: MongoMemoryServer;
let server: Server;
let base = '';

const login = async (email: string, password: string) => {
  const res = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
  return { status: res.status, body: (await res.json()) as { success?: boolean; message?: string; data?: unknown } };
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
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  jest.restoreAllMocks();
  await mongoose.connection.dropDatabase();
  await User.create({ email: 'ana@example.com', name: 'Ana', password: PASSWORD, mustChangePassword: false, role: 'user' });
  await User.create({ email: 'left@example.com', name: 'Left', password: PASSWORD, mustChangePassword: false, role: 'user', enabled: false });
  await User.create({ email: 'sso@example.com', name: 'Sso', password: null, mustChangePassword: false, role: 'user', provider: 'google' });
  await User.create({ email: 'bot@example.com', name: 'Bot', password: PASSWORD, mustChangePassword: false, role: 'user', isServiceAccount: true });
  const org = await CustomerOrg.create({ name: 'Client', slug: 'client', contactEmail: 'ops@client.com', createdBy: new mongoose.Types.ObjectId() });
  await CustomerUser.create({ customerOrgId: org._id, name: 'Cleo', email: 'cleo@client.com', password: await bcrypt.hash(PASSWORD, 4), roleId: new mongoose.Types.ObjectId(), status: 'inactive', mustChangePassword: false });
});

describe('sign-in answers the same before the password matches (AUT-173)', () => {
  it('gives every failure the same status and message', async () => {
    const cases: Array<[string, string]> = [
      ['nobody@example.com', PASSWORD], // no account
      ['ana@example.com', 'Wrong-Horse-99'], // wrong password
      ['left@example.com', 'Wrong-Horse-99'], // switched off
      ['sso@example.com', PASSWORD], // no password (single sign-on)
      ['bot@example.com', PASSWORD], // service account, even with its password
      ['cleo@client.com', 'Wrong-Horse-99'], // portal user, not active
    ];
    const answers = await Promise.all(cases.map(([e, p]) => login(e, p)));
    for (const a of answers) expect(a).toEqual({ status: 401, body: { success: false, message: INVALID_SIGN_IN } });
  });

  it('says more only once the password is right', async () => {
    expect(await login('left@example.com', PASSWORD)).toMatchObject({ status: 401, body: { message: 'Account is disabled' } });
    expect(await login('cleo@client.com', PASSWORD)).toMatchObject({ status: 401, body: { message: 'Account is not active' } });
    expect((await login('ana@example.com', PASSWORD)).status).toBe(200);
  });

  it('does the bcrypt work exactly once on every path, so timing gives nothing away', async () => {
    const spy = jest.spyOn(bcrypt, 'compare');
    for (const [email, password] of [
      ['nobody@example.com', PASSWORD],
      ['ana@example.com', 'Wrong-Horse-99'],
      ['sso@example.com', PASSWORD],
      ['left@example.com', 'Wrong-Horse-99'],
    ]) {
      spy.mockClear();
      await login(email, password);
      expect(spy).toHaveBeenCalledTimes(1);
    }
    // The dummy hash never matches, whatever is typed.
    expect(await passwordMatches('', null)).toBe(false);
    expect(await passwordMatches(PASSWORD, undefined)).toBe(false);
    expect(await passwordMatches(PASSWORD, 'not-a-hash')).toBe(false);
  });

  it('still records why each one failed, for admins', async () => {
    await login('nobody@example.com', PASSWORD);
    await login('sso@example.com', PASSWORD);
    await login('left@example.com', PASSWORD);
    await flushAuditLogs();
    const reasons = (await AuditLog.find({ action: 'auth.login_failed' }).sort({ createdAt: 1 }).lean()).map((a) => a.meta?.reason);
    expect(reasons).toEqual(['unknown_email', 'no_password', 'account_disabled']);
  });
});
