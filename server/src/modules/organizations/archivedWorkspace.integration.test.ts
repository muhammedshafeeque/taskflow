/** AUT-340: archiving a workspace takes effect, and restoring it brings everything back. */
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
import { Role } from '../roles/role.model';
import { ALL_TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { Organization } from './organization.model';
import { OrganizationMember } from './organizationMember.model';
import { forgetWorkspaceStatus } from './workspaceStatus';
import { listOrganizationsForUser } from './organizations.service';
import { notifyUsers } from '../notifications/domainNotify';
import { HrmsEmployee } from '../hrms/models/hrmsEmployee.model';
import { ResourceTeam } from '../resources/models/resourceTeam.model';
import { AccessRule } from '../roles/accessRule.model';

jest.mock('../../services/email.service', () => new Proxy({}, { get: (t: Record<string, unknown>, name: string) => (name === '__esModule' ? true : ['tfEmailWrap', 'escapeHtml', 'tfCta'].includes(name) ? (s: string) => s : (t[name] ??= jest.fn().mockResolvedValue(undefined))) }));
jest.mock('../notifications/domainNotify', () => ({ notifyUsers: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
const id: Record<string, string> = {};
const token: Record<string, string> = {};

async function call(tok: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}`, ...headers }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

beforeAll(async () => {
  // These cover the admin/member switch; per-workspace roles have their own test (AUT-347).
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
  const role = await Role.create({ name: 'All', permissions: [...ALL_TASK_FLOW_PERMISSIONS] });
  const by = new mongoose.Types.ObjectId();
  const [old, other] = await Organization.create([{ name: 'Old Co', slug: 'old', createdBy: by }, { name: 'Other', slug: 'other', createdBy: by }]);
  id.old = String(old._id);
  id.other = String(other._id);
  for (const [name, orgs] of [['admin', [['old', 'org_admin']]], ['member', [['old', 'org_member'], ['other', 'org_member']]], ['solo', [['old', 'org_member']]]] as const) {
    const u = await User.create({ email: `${name}@co.test`, name, password: 'Passw0rd!x', mustChangePassword: false, roleId: role._id });
    id[name] = String(u._id);
    for (const [org, r] of orgs) await OrganizationMember.create({ organization: id[org], user: u._id, role: r, status: 'active' });
    token[name] = (await createToken(id[name], id.old, { name: 't' })).token;
  }
  (notifyUsers as jest.Mock).mockClear();
});

it('archives: members are shut out, tokens refuse, admins can only look and restore', async () => {
  expect((await call(token.member, 'GET', '/assets/assets')).status).toBe(200);
  expect((await call(token.admin, 'PATCH', `/organizations/${id.old}`, { status: 'archived' })).status).toBe(200);

  // Members: left out of their list, can't switch in, and a token made for it stops working.
  expect((await listOrganizationsForUser(id.member)).map((o) => o.id)).toEqual([id.other]);
  expect((await call(token.member, 'POST', `/organizations/${id.old}/switch`)).status).toBe(403);
  const viaToken = await call(token.member, 'GET', '/assets/assets');
  expect([viaToken.status, viaToken.body.message]).toEqual([403, 'This workspace is archived']);
  // Asking for it by header falls back to their open workspace instead.
  const { token: plain } = await createToken(id.member, undefined, { name: 'plain' });
  const me = await call(plain, 'GET', '/assets/assets', undefined, { 'x-organization-id': id.old });
  expect(me.status).toBe(200);
  // Someone whose only workspace is archived has no workspace at all.
  const { token: soloPlain } = await createToken(id.solo, undefined, { name: 'plain' });
  expect((await call(soloPlain, 'GET', '/assets/assets')).status).toBeGreaterThanOrEqual(400);

  // Admins: still listed, can read, can't change, and can restore.
  expect((await listOrganizationsForUser(id.admin)).map((o) => [o.id, o.status])).toEqual([[id.old, 'archived']]);
  expect((await call(token.admin, 'GET', '/assets/assets')).status).toBe(200);
  expect((await call(token.admin, 'POST', '/assets/assets', { name: 'X' })).status).toBe(423);
  expect((await call(token.admin, 'PATCH', `/organizations/${id.old}`, { status: 'active' })).status).toBe(200);
  expect((await call(token.member, 'GET', '/assets/assets')).status).toBe(200);
  expect((await call(token.admin, 'POST', '/assets/assets', { name: 'X' })).status).toBe(201);

  await flushAuditLogs();
  expect((await AuditLog.find({ action: /^organization\.(archived|restored)$/ }).sort({ createdAt: 1 }).lean()).map((a) => a.action)).toEqual(['organization.archived', 'organization.restored']);
  expect((notifyUsers as jest.Mock).mock.calls.map((c) => [c[1], [...c[0]].sort()])).toEqual([
    ['workspace_archived', [id.member, id.solo].sort()],
    ['workspace_restored', [id.member, id.solo].sort()],
  ]);
});

it('switching gives the permissions of the workspace entered, and is audited (AUT-341)', async () => {
  const plain = await Role.create({ name: 'Plain', permissions: ['auth.user.read'] });
  const sales = await Role.create({ name: 'Sales', permissions: ['taskflow.crm.lead.list'] });
  const u = await User.create({ email: 'mover@co.test', name: 'mover', password: 'Passw0rd!x', mustChangePassword: false, roleId: plain._id });
  for (const org of [id.old, id.other]) await OrganizationMember.create({ organization: org, user: u._id, role: 'org_member', status: 'active' });
  // Only in "Other" does a team rule add the Sales role.
  const team = await ResourceTeam.create({ taskflowOrganizationId: id.other, name: 'Sales', memberIds: [u._id], leadId: u._id });
  await HrmsEmployee.create({ taskflowOrganizationId: id.other, userId: u._id, employeeCode: 'M', name: 'Mover', level: 'Lead', joinedDate: new Date() });
  await AccessRule.create({ taskflowOrganizationId: id.other, name: 'Sales leads', teamId: team._id, level: 'Lead', roleIds: [sales._id] });
  const { token: tok } = await createToken(String(u._id), id.old, { name: 't' });

  const r = await call(tok, 'POST', `/organizations/${id.other}/switch`);
  expect(r.status).toBe(200);
  expect(r.body.data.user.activeOrganizationId).toBe(id.other);
  expect(r.body.data.user.permissions).toContain('taskflow.crm.lead.list');
  await flushAuditLogs();
  expect(await AuditLog.exists({ action: 'auth.workspace_switched', user: u._id, resourceId: id.other })).not.toBeNull();
});

describe('last used workspace, links and invitations (AUT-342)', () => {
  it('remembers the workspace switched to and opens it at the next sign-in', async () => {
    expect((await call(token.member, 'POST', `/organizations/${id.other}/switch`)).status).toBe(200);
    expect(String((await User.findById(id.member).lean())?.lastOrganizationId)).toBe(id.other);
    const { attachTaskflowOrganizations } = await import('../auth/auth.service');
    expect((await attachTaskflowOrganizations(id.member, 'not-a-jwt')).activeOrganizationId).toBe(id.other);
    // Archived since: the oldest open one instead.
    await Organization.updateOne({ _id: id.other }, { $set: { status: 'archived' } });
    forgetWorkspaceStatus();
    expect((await attachTaskflowOrganizations(id.member, 'not-a-jwt')).activeOrganizationId).toBe(id.old);
  });

  it('adds the workspace to app links', async () => {
    const { linkWithWorkspace } = jest.requireActual('../notifications/notificationDispatch.service') as typeof import('../notifications/notificationDispatch.service');
    expect(linkWithWorkspace('/issues/AB-1', id.old)).toBe(`/issues/AB-1?ws=${id.old}`);
    expect(linkWithWorkspace('/issues/AB-1?tab=c#x', id.old)).toBe(`/issues/AB-1?tab=c&ws=${id.old}#x`);
    expect(linkWithWorkspace('https://elsewhere.test/a', id.old)).toBe('https://elsewhere.test/a');
    expect(linkWithWorkspace('/a?ws=1', id.old)).toBe('/a?ws=1');
  });

  it('lists my pending invitations, and joins or declines them', async () => {
    const u = await User.create({ email: 'new@co.test', name: 'new', password: 'Passw0rd!x', mustChangePassword: false });
    await OrganizationMember.create({ organization: id.other, user: u._id, role: 'org_member', status: 'invited' });
    await OrganizationMember.create({ organization: id.old, user: u._id, role: 'org_member', status: 'invited' });
    const { token: tok } = await createToken(String(u._id), undefined, { name: 't' });
    const list = await call(tok, 'GET', '/organizations/invitations');
    expect(list.body.data.invitations.map((i: { name: string }) => i.name)).toEqual(['Other', 'Old Co']);
    expect((await call(tok, 'POST', `/organizations/invitations/${id.other}/accept`)).status).toBe(200);
    expect((await call(tok, 'POST', `/organizations/invitations/${id.old}/decline`)).status).toBe(200);
    expect((await OrganizationMember.find({ user: u._id }).lean()).map((m) => [String(m.organization), m.status])).toEqual([[id.other, 'active']]);
    expect((await call(tok, 'POST', `/organizations/invitations/${id.old}/accept`)).status).toBe(404);
  });
});

describe('workspace settings from one source (AUT-343)', () => {
  it('renaming the workspace updates the company profile, a new slug keeps the old one working, and both are audited', async () => {
    const { CoreCompanySettings } = await import('../core/models/coreCompanySettings.model');
    await CoreCompanySettings.create({ taskflowOrganizationId: id.old, companyName: 'Old Co', baseCurrencyCode: 'INR' });
    const r = await call(token.admin, 'PATCH', `/organizations/${id.old}`, { name: 'New Co', slug: 'new-co', logoUrl: '/api/uploads/logo.png' });
    expect(r.status).toBe(200);
    expect((await CoreCompanySettings.findOne({ taskflowOrganizationId: id.old }).lean())).toMatchObject({ companyName: 'New Co', logoUrl: '/api/uploads/logo.png' });
    const { getCompanySettings } = await import('../core/core.service');
    // Even a copy that drifted reads the workspace's own name.
    await CoreCompanySettings.updateOne({ taskflowOrganizationId: id.old }, { $set: { companyName: 'Drifted' } });
    expect((await getCompanySettings(id.old)).companyName).toBe('New Co');

    const { findOrganizationBySlug } = await import('./organizations.service');
    expect(String((await findOrganizationBySlug('old'))?._id)).toBe(id.old);
    expect(String((await findOrganizationBySlug('new-co'))?._id)).toBe(id.old);
    // Nobody else can take the old or the new address.
    expect((await call(token.member, 'PATCH', `/organizations/${id.other}`, { slug: 'old' })).status).toBe(403);
    await OrganizationMember.updateOne({ organization: id.other, user: id.member }, { $set: { role: 'org_admin' } });
    expect((await call(token.member, 'PATCH', `/organizations/${id.other}`, { slug: 'old' })).status).toBe(409);
    expect((await call(token.admin, 'PATCH', `/organizations/${id.old}`, { slug: 'Not ok!' })).status).toBe(400);

    await flushAuditLogs();
    const log = await AuditLog.findOne({ action: 'organization.updated' }).lean();
    expect(log?.meta).toMatchObject({ before: { name: 'Old Co', slug: 'old', logoUrl: '' }, after: { name: 'New Co', slug: 'new-co', logoUrl: '/api/uploads/logo.png' } });
  });
});


describe('creating a workspace (AUT-344)', () => {
  it('only platform admins by default; seeds company settings from the choices, or from the current workspace; audited', async () => {
    const { CoreCompanySettings } = await import('../core/models/coreCompanySettings.model');
    const { PlatformSettings } = await import('../platformSettings/platformSettings.model');
    await CoreCompanySettings.create({ taskflowOrganizationId: id.old, companyName: 'Old Co', baseCurrencyCode: 'INR', country: 'India', countryCode: 'IN', timezone: 'Asia/Kolkata' });
    expect((await call(token.member, 'POST', '/organizations', { name: 'Side' })).status).toBe(403);

    await User.updateOne({ _id: id.admin }, { $set: { role: 'admin' } });
    const made = await call(token.admin, 'POST', '/organizations', { name: 'Gulf', baseCurrencyCode: 'aed', country: 'United Arab Emirates', countryCode: 'ae', timezone: 'Asia/Dubai' });
    expect(made.status).toBe(201);
    const gulf = String(made.body.data.organization._id);
    expect(await CoreCompanySettings.findOne({ taskflowOrganizationId: gulf }).lean()).toMatchObject({ companyName: 'Gulf', baseCurrencyCode: 'AED', countryCode: 'AE', timezone: 'Asia/Dubai' });
    expect(await OrganizationMember.findOne({ organization: gulf, user: id.admin }).lean()).toMatchObject({ role: 'org_admin', status: 'active' });
    // Nothing chosen: start from the workspace they are in.
    const plain = await call(token.admin, 'POST', '/organizations', { name: 'Second' });
    expect(await CoreCompanySettings.findOne({ taskflowOrganizationId: plain.body.data.organization._id }).lean()).toMatchObject({ baseCurrencyCode: 'INR', timezone: 'Asia/Kolkata' });
    expect((await call(token.admin, 'POST', '/organizations', { name: 'Bad', timezone: 'Mars/Base' })).status).toBe(400);

    // The install can let everyone create.
    await PlatformSettings.updateOne({ key: 'default' }, { $set: { workspaceCreation: 'everyone' } }, { upsert: true });
    const { getInstallSettings } = await import('../platformSettings/platformSettings.service');
    await new Promise((r) => setTimeout(r, 0));
    jest.spyOn(Date, 'now').mockReturnValueOnce(Date.now() + 60_000);
    expect((await getInstallSettings()).workspaceCreation).toBe('everyone');
    expect((await call(token.member, 'POST', '/organizations', { name: 'Side' })).status).toBe(201);

    await flushAuditLogs();
    expect(await AuditLog.countDocuments({ action: 'organization.created' })).toBe(3);
  });

  it('leaves nothing behind when seeding fails', async () => {
    const { CoreCompanySettings } = await import('../core/models/coreCompanySettings.model');
    await User.updateOne({ _id: id.admin }, { $set: { role: 'admin' } });
    const spy = jest.spyOn(CoreCompanySettings, 'create').mockRejectedValueOnce(new Error('boom') as never);
    const r = await call(token.admin, 'POST', '/organizations', { name: 'Broken' });
    expect(r.status).toBe(500);
    spy.mockRestore();
    expect(await Organization.exists({ name: 'Broken' })).toBeNull();
    expect(await OrganizationMember.countDocuments({ user: id.admin })).toBe(1);
  });
});
