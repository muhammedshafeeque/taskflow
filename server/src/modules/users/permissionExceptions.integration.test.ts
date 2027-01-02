/** AUT-99: one-person exceptions have a reason and an end date, stop by themselves, and can be reviewed. */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { apiRoutes } from '../../routes';
import { errorHandler } from '../../middleware/errorHandler';
import { migratePermissionExceptionsIfNeeded } from '../../migrations/migratePermissionExceptions';
import { createToken } from '../apiTokens/apiToken.service';
import { AuditLog } from '../auditLogs/auditLog.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { User } from '../auth/user.model';
import { usersWithPermission } from '../auth/usersWithPermission';
import { CoreCompanySettings } from '../core/models/coreCompanySettings.model';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { ReminderLog } from '../reminders/reminderLog.model';
import { Role } from '../roles/role.model';
import { runPermissionExceptions } from './exceptions.service';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

const LEADS = 'taskflow.crm.lead.list';
const DEALS = 'taskflow.crm.deal.list';
const PAYROLL = 'taskflow.hr.payroll.manage';
const DAY = 86_400_000;
const ymd = (days: number) => new Date(Date.now() + days * DAY).toISOString().slice(0, 10);

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let org: string;
const id: Record<string, string> = {};
const token: Record<string, string> = {};

async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token[who]}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}
const setFor = (actor: string, who: string, body: Record<string, unknown>) => call(actor, 'PATCH', `/auth/users/${id[who]}/permissions`, { granted: [], revoked: [], ...body });
const review = (actor: string, who: string, body: Record<string, unknown>) => call(actor, 'POST', `/auth/users/${id[who]}/exceptions/review`, body);
const list = async (query = '') => (await call('adam', 'GET', `/auth/users/exceptions${query}`)).body.data as Array<Record<string, any>>;
const can = async (who: string, permission: string) => (await call('adam', 'GET', `/core/access/explain?userId=${id[who]}&permission=${permission}`)).body.data.allowed as boolean;
// With roles per workspace (WORKSPACE_ROLES, AUT-413) exceptions live on the membership; this file runs both ways.
const perWorkspace = () => ['1', 'true', 'yes'].includes(String(process.env.WORKSPACE_ROLES ?? '').toLowerCase());
const stored = async (who: string) =>
  perWorkspace()
    ? ((await OrganizationMember.findOne({ organization: org, user: id[who] }).lean())!.permissionOverrides as Awaited<ReturnType<typeof accountStored>>)
    : accountStored(who);
const accountStored = async (who: string) => (await User.findById(id[who]).lean())!.permissionOverrides;
/** End someone's first exception a second ago, where it is kept. */
const endFirstNow = (who: string) =>
  perWorkspace()
    ? OrganizationMember.updateOne({ organization: org, user: id[who] }, { $set: { 'permissionOverrides.details.0.expiresAt': new Date(Date.now() - 1000) } })
    : User.updateOne({ _id: id[who] }, { $set: { 'permissionOverrides.details.0.expiresAt': new Date(Date.now() - 1000) } });

async function person(name: string, roleId?: unknown, extra: Record<string, unknown> = {}, workspace = org) {
  const u = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false, roleId, ...extra });
  id[name] = String(u._id);
  await OrganizationMember.create({ organization: workspace, user: u._id, role: 'org_member', status: 'active' });
  token[name] = (await createToken(id[name], workspace, { name: 't' })).token;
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
  await flushAuditLogs();
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  await ReminderLog.syncIndexes();
  (notifyUser as jest.Mock).mockClear();
  org = String((await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() }))._id);
  const other = String((await Organization.create({ name: 'Other', slug: 'other', createdBy: new mongoose.Types.ObjectId() }))._id);
  await CoreCompanySettings.create({ taskflowOrganizationId: org, companyName: 'Co', timezone: 'Asia/Kolkata' });
  const sales = await Role.create({ name: 'Sales', permissions: [LEADS] });
  const manager = await Role.create({ name: 'Manager', permissions: [LEADS, 'auth.user.read', 'auth.user.update', 'auth.role.read'] });
  await person('adam', undefined, { role: 'admin' });
  await person('mia', manager._id);
  await person('sara', sales._id);
  await person('zed', sales._id, { permissionOverrides: { granted: [DEALS], revoked: [] } }, other);
});

it('gives access for two weeks with a reason, then access drops and the exception goes away', async () => {
  expect((await setFor('adam', 'sara', { granted: [DEALS] })).body.message).toMatch(/why/);
  expect((await setFor('adam', 'sara', { granted: [DEALS], reason: 'x', expiresAt: ymd(-2) })).status).toBe(400);
  expect((await setFor('adam', 'sara', { granted: [DEALS], reason: 'x', expiresAt: '2027-02-31' })).status).toBe(400);
  expect(await can('sara', DEALS)).toBe(false);

  const lastDay = ymd(14);
  expect((await setFor('adam', 'sara', { granted: [DEALS], reason: 'Covers Maya', expiresAt: lastDay })).status).toBe(200);
  expect(await can('sara', DEALS)).toBe(true);
  expect(await usersWithPermission(DEALS, org)).toContain(id.sara);
  expect(await list()).toEqual([expect.objectContaining({ permission: DEALS, effect: 'grant', reason: 'Covers Maya', grantedBy: 'adam', lastDay })]);
  // Through the whole last day in the company's time zone.
  expect((await stored('sara')).details![0].expiresAt!.toISOString()).toBe(new Date(`${ymd(15)}T00:00:00+05:30`).toISOString());

  // The moment it ends it no longer counts, before the job has run.
  await endFirstNow('sara');
  expect(await can('sara', DEALS)).toBe(false);
  expect(await usersWithPermission(DEALS, org)).not.toContain(id.sara);
  expect(await list()).toEqual([]);
  expect((await stored('sara')).granted).toEqual([DEALS]);

  expect(await runPermissionExceptions()).toBe(1);
  expect(await stored('sara')).toMatchObject({ granted: [], revoked: [], details: [] });
  expect(await runPermissionExceptions()).toBe(0);
  await flushAuditLogs();
  expect(await AuditLog.findOne({ action: 'user.exception.expire' }).lean()).toMatchObject({ resourceId: id.sara, meta: { permission: DEALS, reason: 'Covers Maya' } });
});

it('a limit that ends gives the permission back', async () => {
  await setFor('adam', 'sara', { revoked: [LEADS], reason: 'Audit', expiresAt: ymd(5) });
  expect(await can('sara', LEADS)).toBe(false);
  expect(await usersWithPermission(LEADS, org)).not.toContain(id.sara);
  await endFirstNow('sara');
  expect(await can('sara', LEADS)).toBe(true);
  expect(await usersWithPermission(LEADS, org)).toContain(id.sara);
});

it('nobody hands out what they do not hold: not by granting, extending, lifting or timing a limit', async () => {
  const why = { reason: 'Cover' };
  expect((await setFor('mia', 'sara', { granted: [PAYROLL], ...why, expiresAt: ymd(3) })).status).toBe(403);
  await setFor('adam', 'sara', { granted: [PAYROLL], revoked: [DEALS], ...why, expiresAt: ymd(5) });

  const grant = { permission: PAYROLL, effect: 'grant' };
  expect((await review('mia', 'sara', { ...grant, action: 'keep', expiresAt: ymd(9) })).status).toBe(403);
  expect((await review('mia', 'sara', { ...grant, action: 'keep', expiresAt: null })).status).toBe(403);
  expect((await review('mia', 'sara', { ...grant, action: 'keep', expiresAt: ymd(2) })).status).toBe(200);
  expect((await review('mia', 'sara', { permission: DEALS, effect: 'revoke', action: 'remove' })).status).toBe(403);
  expect((await review('mia', 'sara', { permission: DEALS, effect: 'revoke', action: 'keep', expiresAt: ymd(2) })).status).toBe(403);
  // A limit with an end date hands the permission back later.
  expect((await setFor('mia', 'sara', { granted: [PAYROLL], revoked: [DEALS, 'taskflow.crm.quote.list'], ...why, expiresAt: ymd(3) })).status).toBe(403);
  expect((await setFor('mia', 'sara', { granted: [PAYROLL], revoked: [DEALS, 'taskflow.crm.quote.list'], ...why })).status).toBe(200);
  expect((await review('mia', 'sara', { ...grant, action: 'remove' })).status).toBe(200);
  // Not on your own account, nor without the right to change people.
  await User.updateOne({ _id: id.mia }, { $set: { permissionOverrides: { granted: [DEALS], revoked: [] } } });
  expect((await review('mia', 'mia', { permission: DEALS, effect: 'grant', action: 'remove' })).status).toBe(403);
  expect((await review('sara', 'mia', { permission: DEALS, effect: 'grant', action: 'remove' })).status).toBe(403);
});

it('lists, filters and reviews the exceptions of this workspace only', async () => {
  await setFor('adam', 'sara', { granted: [DEALS], reason: 'Short', expiresAt: ymd(4) });
  await setFor('adam', 'sara', { granted: [DEALS, PAYROLL], reason: 'Long' });
  // The one that was there keeps its reason and end date.
  expect((await list()).map((r) => [r.permission, r.reason, r.lastDay])).toEqual([[DEALS, 'Short', ymd(4)], [PAYROLL, 'Long', null]]);
  expect((await list('?expiring=1')).map((r) => r.permission)).toEqual([DEALS]);
  expect((await list('?permission=payroll')).map((r) => r.permission)).toEqual([PAYROLL]);
  expect(await list(`?userId=${id.mia}`)).toEqual([]);
  expect(await list(`?userId=${id.zed}`)).toEqual([]);
  expect((await call('sara', 'GET', '/auth/users/exceptions')).status).toBe(403);
  expect((await review('adam', 'zed', { permission: DEALS, effect: 'grant', action: 'remove' })).status).toBe(404);

  const pay = { permission: PAYROLL, effect: 'grant' };
  expect((await review('adam', 'sara', { ...pay, action: 'keep', reason: ' ' })).status).toBe(400);
  expect((await review('adam', 'sara', { ...pay, action: 'keep', reason: 'Year end', expiresAt: ymd(20) })).body.data).toMatchObject({ reason: 'Year end', lastDay: ymd(20), reviewedBy: 'adam' });
  expect((await review('adam', 'sara', { ...pay, action: 'remove' })).body.data).toBeNull();
  expect(await can('sara', PAYROLL)).toBe(false);
  await flushAuditLogs();
  expect(await AuditLog.countDocuments({ action: { $in: ['user.exception.review', 'user.exception.remove'] }, user: id.adam })).toBe(2);
});

it('tells the person and the granter once, three days ahead', async () => {
  await setFor('adam', 'sara', { granted: [DEALS], reason: 'Cover', expiresAt: ymd(10) });
  expect(await runPermissionExceptions()).toBe(0);
  const later = new Date(Date.now() + 8.5 * DAY);
  expect(await runPermissionExceptions(later)).toBe(1);
  expect(await runPermissionExceptions(later)).toBe(0);
  const sent = (notifyUser as jest.Mock).mock.calls.map(([n]) => n).filter((n) => n.eventKey === 'access_exception_ending');
  expect(sent.map((n) => n.userId).sort()).toEqual([id.sara, id.adam].sort());
});

it('migrates older exceptions, and leaves time-limited grants out of project auto-membership', async () => {
  await User.collection.updateOne({ _id: new mongoose.Types.ObjectId(id.sara) }, { $set: { permissionOverrides: { granted: [DEALS], revoked: [LEADS] } } });
  expect(await migratePermissionExceptionsIfNeeded()).toEqual({ users: 2 });
  expect(await migratePermissionExceptionsIfNeeded()).toEqual({ users: 0 });
  expect((await list()).map((r) => [r.permission, r.effect, r.reason, r.lastDay, r.grantedBy])).toEqual([
    [DEALS, 'grant', 'Migrated', null, null],
    [LEADS, 'revoke', 'Migrated', null, null],
  ]);

  await setFor('adam', 'mia', { granted: ['project.project.create'], reason: 'Cover', expiresAt: ymd(3) });
  expect((await User.findById(id.mia).lean())!.permissions).not.toContain('project.project.create');
  expect(await can('mia', 'project.project.create')).toBe(true);
});
