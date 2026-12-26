/**
 * AUT-191: two-factor, the idle timeout, the default role, the module switches and the active currencies belong to
 * each workspace. Changing them in one workspace leaves the others alone; the server's defaults need a platform admin.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { apiRoutes } from '../../routes';
import { errorHandler } from '../../middleware/errorHandler';
import { User } from '../auth/user.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { createToken } from '../apiTokens/apiToken.service';
import { Role } from '../roles/role.model';
import { Currency } from '../core/models/currency.model';
import { SYSTEM_ADMIN_PERMISSIONS } from '../../shared/constants/accessRoleTemplates';
import { AuditLog } from '../auditLogs/auditLog.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { getPlatformSettings, signInPolicyFor, updatePlatformSettings } from './platformSettings.service';
import { forgetWorkspaceOverrides } from './workspaceSettings';
import { invalidatePlatformModuleCache } from '../core/core.service';
import { PlatformSettings } from './platformSettings.model';
import { WorkspaceSettings } from './workspaceSettings.model';
import { migrateWorkspaceSettingsIfNeeded } from '../../migrations/migrateWorkspaceSettings';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
const id: Record<string, string> = {};
const token: Record<string, string> = {};
const org: Record<string, string> = {};

async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token[who]}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}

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
  await new Promise((r) => server.close(r));
  await flushAuditLogs();
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  forgetWorkspaceOverrides();
  invalidatePlatformModuleCache();
  await updatePlatformSettings({ requireTwoFactor: false, sessionIdleHours: 24, loginLockoutAttempts: 10 }, { id: '', permissions: [] } as never);
  const sys = await Role.create({ name: 'System Admin', permissions: SYSTEM_ADMIN_PERMISSIONS });
  await Currency.create([{ code: 'USD', name: 'US Dollar', symbol: '$' }, { code: 'EUR', name: 'Euro', symbol: '€' }]);
  for (const o of ['a', 'b']) org[o] = String((await Organization.create({ name: o.toUpperCase(), slug: o, createdBy: new mongoose.Types.ObjectId() }))._id);
  // Ana runs workspace A, Bea runs B, Max is in both, Root is the platform administrator in A.
  const people: Array<[string, string[], Record<string, unknown>]> = [['ana', ['a'], { roleId: sys._id }], ['bea', ['b'], { roleId: sys._id }], ['max', ['a', 'b'], {}], ['root', ['a'], { role: 'admin' }]];
  for (const [name, orgs, extra] of people) {
    const u = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false, role: 'user', ...extra });
    id[name] = String(u._id);
    for (const o of orgs) await OrganizationMember.create({ organization: org[o], user: u._id, role: 'org_member', status: 'active' });
    token[name] = (await createToken(id[name], org[orgs[0]], { name: 't' })).token;
  }
});

describe('workspace settings stay in their workspace (AUT-191)', () => {
  it('requires two-factor only where it was turned on, and for people in both the strictest applies', async () => {
    expect((await call('ana', 'PATCH', '/core/preferences', { requireTwoFactor: true })).status).toBe(200);
    // Ana now has to set up two-factor herself, so read the setting directly.
    expect((await getPlatformSettings(org.a)).requireTwoFactor).toBe(true);
    expect((await call('ana', 'GET', '/core/modules')).body.data).toMatchObject({ code: 'TWO_FACTOR_SETUP_REQUIRED' });
    expect((await call('bea', 'GET', '/core/security')).body.data.requireTwoFactor).toBe(false);
    // Bea only belongs to B, so she carries on; Max is also in A, so he has to set it up.
    expect((await call('bea', 'GET', '/core/modules')).status).toBe(200);
    expect((await call('max', 'GET', '/core/modules')).body.data).toMatchObject({ code: 'TWO_FACTOR_SETUP_REQUIRED' });
    expect((await PlatformSettings.findOne({ key: 'default' }).lean())!.requireTwoFactor).toBe(false);
  });

  it('keeps the idle timeout per workspace and uses the shortest for someone in several', async () => {
    expect((await call('bea', 'PATCH', '/core/preferences', { sessionIdleHours: 2 })).status).toBe(200);
    expect((await getPlatformSettings(org.b)).sessionIdleHours).toBe(2);
    expect((await getPlatformSettings(org.a)).sessionIdleHours).toBe(24);
    expect((await signInPolicyFor(id.ana)).sessionIdleHours).toBe(24);
    expect((await signInPolicyFor(id.max)).sessionIdleHours).toBe(2);
    const prefs = (await call('bea', 'GET', '/core/preferences')).body.data;
    expect(prefs).toMatchObject({ sessionIdleHours: 2, workspaceId: org.b, setByWorkspace: ['sessionIdleHours'], install: { sessionIdleHours: 24 } });
  });

  it('turns modules and currencies off for one workspace only', async () => {
    expect((await call('ana', 'PATCH', '/core/modules', { hrms: false })).status).toBe(200);
    expect((await call('ana', 'GET', '/core/modules')).body.data.hrms).toBe(false);
    expect((await call('bea', 'GET', '/core/modules')).body.data.hrms).toBe(true);

    expect((await call('ana', 'PATCH', '/core/currencies/EUR', { isActive: false })).status).toBe(200);
    const codes = async (who: string) => (await call(who, 'GET', '/core/currencies')).body.data.map((c: { code: string }) => c.code);
    expect(await codes('ana')).toEqual(['USD']);
    expect(await codes('bea')).toEqual(['EUR', 'USD']);
    expect((await Currency.findOne({ code: 'EUR' }).lean())!.isActive).toBe(true);
  });

  it("lets only a platform administrator change the server's defaults", async () => {
    // The form sends every field back; an unchanged server-wide one is left alone.
    expect((await call('ana', 'PATCH', '/core/preferences', { sessionIdleHours: 8, loginLockoutAttempts: 10 })).status).toBe(200);
    expect((await call('ana', 'PATCH', '/core/preferences', { loginLockoutAttempts: 3 })).status).toBe(403);
    expect((await call('ana', 'PATCH', '/core/preferences', { scope: 'install', requireTwoFactor: true })).status).toBe(403);
    expect((await call('ana', 'PATCH', '/core/modules', { scope: 'install', hrms: false })).status).toBe(403);
    expect((await call('ana', 'PATCH', '/core/currencies/EUR', { scope: 'install', isActive: false })).status).toBe(403);
    expect((await call('root', 'PATCH', '/core/preferences', { loginLockoutAttempts: 3 })).status).toBe(200);
    expect((await getPlatformSettings(null)).loginLockoutAttempts).toBe(3);
    await flushAuditLogs();
    const audit = await AuditLog.findOne({ action: 'platform.settings.update', 'meta.scope': 'workspace' }).lean();
    expect(audit?.meta).toMatchObject({ workspaceId: org.a, before: { sessionIdleHours: 24 }, after: { sessionIdleHours: 8 } });
  });

  it("copies today's values to every existing workspace once", async () => {
    await PlatformSettings.updateOne({ key: 'default' }, { $set: { requireTwoFactor: true, sessionIdleHours: 6 } });
    await Currency.updateOne({ code: 'EUR' }, { $set: { isActive: false } });
    expect(await migrateWorkspaceSettingsIfNeeded()).toEqual({ workspaces: 2 });
    expect(await migrateWorkspaceSettingsIfNeeded()).toEqual({ workspaces: 0 });
    const a = await WorkspaceSettings.findOne({ organizationId: org.a }).lean();
    expect(a).toMatchObject({ requireTwoFactor: true, sessionIdleHours: 6 });
    expect((a!.currencies as unknown as Record<string, boolean>).EUR).toBe(false);
    // Afterwards the server default can change without moving the workspaces that existed.
    await PlatformSettings.updateOne({ key: 'default' }, { $set: { requireTwoFactor: false } });
    forgetWorkspaceOverrides();
    expect((await getPlatformSettings(org.a)).requireTwoFactor).toBe(true);
  });
});
