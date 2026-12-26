/**
 * AUT-178: security events are audited with IP, browser and session; new browsers and account changes are emailed
 * with an "It wasn't me" link; Core → Security shows recent failed sign-ins.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { apiRoutes } from '../../routes';
import { errorHandler } from '../../middleware/errorHandler';
import { User } from './user.model';
import { Role } from '../roles/role.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { AuditLog } from '../auditLogs/auditLog.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { forgetAccessRules } from './accessProfile';
import { KnownDevice, deviceLabel } from './securityAlerts';
import { sendSecurityAlertEmail } from '../../services/email.service';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../services/email.service', () => ({
  ...jest.requireActual('../../services/email.service'),
  sendSecurityAlertEmail: jest.fn().mockResolvedValue(undefined),
  sendForgotPasswordEmail: jest.fn().mockResolvedValue(undefined),
}));
jest.setTimeout(180_000);

const CHROME_WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const FIREFOX_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14.1; rv:133.0) Gecko/20100101 Firefox/133.0';
const PASSWORD = 'Correct-Horse-1';

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let userId = '';
let orgId = '';

async function call(method: string, path: string, body?: unknown, opts: { token?: string; ua?: string } = {}) {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'User-Agent': opts.ua ?? CHROME_WIN, ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}
const signIn = (ua = CHROME_WIN, email = 'ana@example.com', password = PASSWORD) => call('POST', '/auth/login', { email, password }, { ua });
const audits = async (action: string) => {
  await flushAuditLogs();
  return AuditLog.find({ action }).sort({ createdAt: 1 }).lean();
};
const alerts = () => (sendSecurityAlertEmail as jest.Mock).mock.calls.map(([to, p]) => ({ to, subject: p.subject, device: p.device, notMeUrl: p.notMeUrl }));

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
  jest.clearAllMocks();
  forgetAccessRules();
  await mongoose.connection.dropDatabase();
  const admin = await Role.create({ name: 'Admin-ish', permissions: ['taskflow.platform.settings.manage'] });
  const u = await User.create({ email: 'ana@example.com', name: 'Ana Silva', password: PASSWORD, mustChangePassword: false, role: 'user', roleId: admin._id });
  userId = String(u._id);
  const org = await Organization.create({ name: 'Co', slug: 'co', createdBy: u._id });
  orgId = String(org._id);
  await OrganizationMember.create({ organization: org._id, user: u._id, role: 'org_member', status: 'active' });
});

describe('security events (AUT-178)', () => {
  it('names the browser without its version', () => {
    expect(deviceLabel(CHROME_WIN)).toBe('Chrome on Windows');
    expect(deviceLabel(FIREFOX_MAC)).toBe('Firefox on macOS');
    expect(deviceLabel(undefined)).toBe('an unknown browser');
  });

  it('records failed sign-ins with the email tried, the IP and the browser', async () => {
    expect((await signIn(CHROME_WIN, 'nobody@example.com')).status).toBe(401);
    expect((await signIn(FIREFOX_MAC, 'ana@example.com', 'wrong-password-1')).status).toBe(401);
    const failed = await audits('auth.login_failed');
    expect(failed).toHaveLength(2);
    expect(failed[0]).toMatchObject({ meta: { email: 'nobody@example.com', reason: 'unknown_email', userAgent: CHROME_WIN } });
    expect(failed[0].ip).toBeTruthy();
    expect(String(failed[1].user)).toBe(userId);
    expect(failed[1].meta).toMatchObject({ email: 'ana@example.com', reason: 'wrong_password', userAgent: FIREFOX_MAC });
  });

  it('emails about a new browser, not the first one, and the link signs everyone out once', async () => {
    const first = await signIn(CHROME_WIN);
    expect(first.status).toBe(200);
    await signIn(CHROME_WIN);
    expect(alerts()).toEqual([]);
    const other = await signIn(FIREFOX_MAC);
    expect(other.status).toBe(200);
    await new Promise((r) => setTimeout(r, 50));
    expect(alerts()).toEqual([expect.objectContaining({ to: 'ana@example.com', subject: 'New sign-in to your Atrium account', device: 'Firefox on macOS' })]);
    expect(await KnownDevice.countDocuments({ userId })).toBe(2);
    expect((await audits('auth.new_device'))[0].meta).toMatchObject({ device: 'Firefox on macOS' });

    const token = new URL(alerts()[0].notMeUrl).searchParams.get('token');
    const res = await call('POST', '/auth/not-me', { token });
    expect(res.status).toBe(200);
    expect(res.body.data.signedOutSessions).toBe(3);
    expect((await call('POST', '/auth/refresh', { refreshToken: first.body.data.tokens.refreshToken })).status).toBe(401);
    expect((await call('POST', '/auth/not-me', { token })).status).toBe(409);
    expect((await call('POST', '/auth/not-me', { token: 'nonsense' })).status).toBe(400);
    expect(await audits('auth.not_me')).toHaveLength(1);
  });

  it('records and emails password changes, with the session they came from; and sign-outs and reset requests', async () => {
    const s = await signIn();
    const token = s.body.data.tokens.accessToken;
    const sid = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).sid;
    expect((await call('PATCH', '/auth/me/password', { currentPassword: PASSWORD, newPassword: 'Second-Horse-22' }, { token })).status).toBe(200);
    await new Promise((r) => setTimeout(r, 50));
    expect(alerts().map((a) => a.subject)).toEqual(['Your Atrium password was changed']);
    expect((await audits('auth.password_changed'))[0].meta).toMatchObject({ userAgent: CHROME_WIN, sessionId: sid });

    expect((await call('POST', '/auth/logout', { refreshToken: s.body.data.tokens.refreshToken })).status).toBe(200);
    expect((await audits('auth.logout'))[0]).toMatchObject({ resourceId: userId, meta: { sessionId: sid } });

    await call('POST', '/auth/forgot-password', { email: 'ana@example.com' });
    await call('POST', '/auth/forgot-password', { email: 'ghost@example.com' });
    expect((await audits('auth.password_reset_requested')).map((a) => a.meta?.matched)).toEqual([true, false]);
  });

  it('shows recent failed sign-ins of the workspace in Core → Security', async () => {
    const outsider = await User.create({ email: 'out@example.com', name: 'Out', password: PASSWORD, mustChangePassword: false, role: 'user' });
    await signIn(CHROME_WIN, 'ana@example.com', 'wrong-password-1');
    await signIn(FIREFOX_MAC, 'ana@example.com', 'wrong-password-2');
    await signIn(CHROME_WIN, 'out@example.com', 'wrong-password-3');
    const token = (await signIn()).body.data.tokens.accessToken;
    await flushAuditLogs();
    const res = await call('GET', '/core/security/failed-sign-ins', undefined, { token });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([expect.objectContaining({ userId, email: 'ana@example.com', count: 2, lastBrowser: FIREFOX_MAC, reasons: ['wrong_password'] })]);
    expect(res.body.data.some((r: { userId: string }) => r.userId === String(outsider._id))).toBe(false);
    void orgId;
  });
});
