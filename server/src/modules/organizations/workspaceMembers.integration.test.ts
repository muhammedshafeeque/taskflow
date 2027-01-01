/** AUT-346: members page rules: roles, suspend, remove, leave and handing over ownership. */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { errorHandler } from '../../middleware/errorHandler';
import { apiRoutes } from '../../routes';
import { createToken } from '../apiTokens/apiToken.service';
import { ApiToken } from '../apiTokens/apiToken.model';
import { AuditLog } from '../auditLogs/auditLog.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { User } from '../auth/user.model';
import { Role } from '../roles/role.model';
import { ALL_TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { Organization } from './organization.model';
import { OrganizationMember } from './organizationMember.model';
import { forgetWorkspaceStatus } from './workspaceStatus';
import { notifyUsers } from '../notifications/domainNotify';

jest.mock('../../services/email.service', () => new Proxy({}, { get: (t: Record<string, unknown>, name: string) => (name === '__esModule' ? true : ['tfEmailWrap', 'escapeHtml', 'tfCta'].includes(name) ? (s: string) => s : (t[name] ??= jest.fn().mockResolvedValue(undefined))) }));
jest.mock('../notifications/domainNotify', () => ({ notifyUsers: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
const id: Record<string, string> = {};
const token: Record<string, string> = {};
async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token[who]}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } }; // eslint-disable-line @typescript-eslint/no-explicit-any
}
const m = (who: string) => `/organizations/${id.ws}/members/${id[who]}`;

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
  // Audit entries from the test before are written late; let them land before the database is cleared.
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  forgetWorkspaceStatus();
  (notifyUsers as jest.Mock).mockClear();
  const role = await Role.create({ name: 'All', permissions: [...ALL_TASK_FLOW_PERMISSIONS] });
  for (const name of ['owner', 'admin', 'dev', 'temp']) id[name] = String((await User.create({ email: `${name}@co.test`, name, password: 'Passw0rd!x', mustChangePassword: false, roleId: role._id }))._id);
  id.ws = String((await Organization.create({ name: 'Co', slug: 'co', createdBy: id.owner }))._id);
  id.other = String((await Organization.create({ name: 'Other', slug: 'other', createdBy: id.dev }))._id);
  await OrganizationMember.create([
    { organization: id.ws, user: id.owner, role: 'org_admin' },
    { organization: id.ws, user: id.admin, role: 'org_admin' },
    { organization: id.ws, user: id.dev, role: 'org_member' },
    { organization: id.ws, user: id.temp, role: 'org_member', status: 'invited' },
    { organization: id.other, user: id.dev, role: 'org_admin' },
  ]);
  for (const name of ['owner', 'admin', 'dev']) token[name] = (await createToken(id[name], id.ws, { name: 't' })).token;
});

it('lists everyone for admins, with owner, joined and last active; members see the active ones', async () => {
  await call('dev', 'GET', '/assets/assets');
  await new Promise((r) => setTimeout(r, 100));
  const all = (await call('admin', 'GET', `/organizations/${id.ws}/members`)).body.data.members;
  expect(all.map((x: { user: { name: string }; status: string; isOwner: boolean }) => [x.user.name, x.status, x.isOwner]).sort()).toEqual([
    ['admin', 'active', false], ['dev', 'active', false], ['owner', 'active', true], ['temp', 'invited', false],
  ]);
  expect(all.find((x: { user: { name: string } }) => x.user.name === 'dev').lastActiveAt).toBeTruthy();
  expect((await call('dev', 'GET', `/organizations/${id.ws}/members`)).body.data.members).toHaveLength(3);
});

it('suspends and reactivates, and a suspended member is shut out and loses this workspace’s tokens only', async () => {
  const { token: otherTok } = await createToken(id.dev, id.other, { name: 'other' });
  expect((await call('dev', 'POST', `${m('admin')}/suspend`)).status).toBe(403);
  expect((await call('admin', 'POST', `${m('owner')}/suspend`)).status).toBe(400);
  expect((await call('admin', 'POST', `${m('dev')}/suspend`)).status).toBe(200);
  expect((await call('dev', 'GET', '/assets/assets')).status).not.toBe(200);
  expect(await ApiToken.countDocuments({ userId: id.dev, organizationId: id.ws, revokedAt: { $exists: true } })).toBe(1);
  expect(await ApiToken.countDocuments({ userId: id.dev, organizationId: id.other, revokedAt: { $exists: false } })).toBe(1);
  expect(otherTok).toBeTruthy();
  expect((await call('admin', 'POST', `${m('dev')}/reactivate`)).status).toBe(200);
  expect((await OrganizationMember.findOne({ organization: id.ws, user: id.dev }).lean())?.status).toBe('active');
});

it('keeps exactly one owner: no demoting, removing or leaving until ownership is accepted by someone else', async () => {
  expect((await call('admin', 'PATCH', m('owner'), { role: 'org_member' })).status).toBe(400);
  expect((await call('admin', 'DELETE', m('owner'))).status).toBe(400);
  expect((await call('owner', 'DELETE', m('owner'))).status).toBe(400);
  expect((await call('admin', 'POST', `/organizations/${id.ws}/owner/offer`, { userId: id.dev })).status).toBe(403);
  expect((await call('owner', 'POST', `/organizations/${id.ws}/owner/offer`, { userId: id.temp })).status).toBe(400);
  expect((await call('owner', 'POST', `/organizations/${id.ws}/owner/offer`, { userId: id.dev })).status).toBe(200);
  // Not yet theirs until they accept.
  expect(String((await Organization.findById(id.ws).lean())?.createdBy)).toBe(id.owner);
  expect((await call('admin', 'POST', `/organizations/${id.ws}/owner/accept`)).status).toBe(404);
  expect((await call('dev', 'POST', `/organizations/${id.ws}/owner/accept`)).status).toBe(200);
  const org = await Organization.findById(id.ws).lean();
  expect([String(org?.createdBy), org?.pendingOwnerId ?? null]).toEqual([id.dev, null]);
  expect((await OrganizationMember.findOne({ organization: id.ws, user: id.dev }).lean())?.role).toBe('org_admin');
  // The old owner can leave now.
  expect((await call('owner', 'DELETE', m('owner'))).status).toBe(200);
});

it('removing ends their tokens for this workspace, and every change is audited and the person told', async () => {
  expect((await call('admin', 'PATCH', m('dev'), { role: 'org_admin' })).status).toBe(200);
  expect((await call('admin', 'DELETE', m('dev'))).status).toBe(200);
  expect((await call('dev', 'GET', '/assets/assets')).status).not.toBe(200);
  expect(await ApiToken.countDocuments({ userId: id.dev, organizationId: id.ws, revokedAt: { $exists: false } })).toBe(0);
  await flushAuditLogs();
  expect((await AuditLog.find({ action: /^organization\.member_/ }).lean()).map((a) => a.action).sort()).toEqual(['organization.member_removed', 'organization.member_role_changed']);
  expect((notifyUsers as jest.Mock).mock.calls.map((c) => c[0])).toEqual([[id.dev], [id.dev]]);
});

describe('removing a member also removes their place in projects (AUT-374)', () => {
  it('asks for a new lead, then removes memberships and invitations, ends bookings and keeps other workspaces', async () => {
    const { Project } = await import('../projects/project.model');
    const { ProjectMember } = await import('../projects/projectMember.model');
    const { ProjectInvitation } = await import('../projects/projectInvitation.model');
    const { ResourceAllocation } = await import('../resources/models/resourceAllocation.model');
    const { addDays, today } = await import('../resources/planning');
    const led = await Project.create({ name: 'App', key: 'APP', lead: id.dev, taskflowOrganizationId: id.ws });
    const other = await Project.create({ name: 'Web', key: 'WEB', lead: id.owner, taskflowOrganizationId: id.ws });
    const elsewhere = await Project.create({ name: 'Theirs', key: 'THR', lead: id.dev, taskflowOrganizationId: id.other });
    await ProjectMember.create([{ project: led._id, user: id.dev }, { project: other._id, user: id.dev }, { project: elsewhere._id, user: id.dev }]);
    await ProjectInvitation.create({ project: other._id, user: id.dev, invitedBy: id.owner });
    const running = await ResourceAllocation.create({ taskflowOrganizationId: id.ws, userId: id.dev, projectId: other._id, percent: 50, startDate: addDays(today(), -10) });
    const later = await ResourceAllocation.create({ taskflowOrganizationId: id.ws, userId: id.dev, projectId: other._id, percent: 50, startDate: addDays(today(), 5) });
    const keepOther = await ResourceAllocation.create({ taskflowOrganizationId: id.other, userId: id.dev, projectId: elsewhere._id, percent: 50, startDate: addDays(today(), -10) });

    const refused = await call('admin', 'DELETE', m('dev'));
    expect(refused.status).toBe(409);
    expect(refused.body.message).toMatch(/lead a project \(APP\)/);
    expect(await OrganizationMember.exists({ organization: id.ws, user: id.dev })).toBeTruthy();
    expect((await call('admin', 'DELETE', `${m('dev')}?newLeadId=${id.dev}`)).status).toBe(400);
    expect((await call('admin', 'DELETE', `${m('dev')}?newLeadId=${id.temp}`)).status).toBe(400); // only invited

    const done = await call('admin', 'DELETE', m('dev'), { newLeadId: id.admin });
    expect(done.status).toBe(200);
    expect(done.body.data).toEqual({ removed: true, projectMemberships: 2, projectInvitations: 1, bookingsEnded: 2, newLeadFor: [{ id: String(led._id), key: 'APP', name: 'App' }] });
    expect(String((await Project.findById(led._id).lean())!.lead)).toBe(id.admin);
    expect(await ProjectMember.exists({ project: led._id, user: id.admin })).toBeTruthy();
    expect(await ProjectMember.countDocuments({ user: id.dev })).toBe(1); // the other workspace's project
    expect((await ResourceAllocation.findById(running._id).lean())!.endDate).not.toBeNull();
    expect(await ResourceAllocation.exists({ _id: later._id })).toBeNull();
    expect((await ResourceAllocation.findById(keepOther._id).lean())!.endDate).toBeNull();
    await flushAuditLogs();
    expect((await AuditLog.findOne({ action: 'organization.member_removed' }).lean())?.meta).toMatchObject({ projectMemberships: 2, bookingsEnded: 2, newLeadFor: ['APP'] });
  });
});
