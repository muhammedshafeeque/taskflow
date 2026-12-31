/** AUT-345: export a workspace, and delete it after a 30-day grace period. */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { Readable } from 'stream';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { errorHandler } from '../../middleware/errorHandler';
import { apiRoutes } from '../../routes';
import { setStorageForTests, type StorageDriver } from '../../services/storage';
import { createToken } from '../apiTokens/apiToken.service';
import { ApiToken } from '../apiTokens/apiToken.model';
import { AuditLog } from '../auditLogs/auditLog.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { User } from '../auth/user.model';
import { Project } from '../projects/project.model';
import { Issue } from '../issues/issue.model';
import { Organization } from './organization.model';
import { OrganizationMember } from './organizationMember.model';
import { forgetWorkspaceStatus } from './workspaceStatus';
import { purgeDueWorkspaces, WorkspaceExport } from './workspaceLifecycle';
import * as twoFactor from '../auth/twoFactor.service';

jest.mock('../../services/email.service', () => new Proxy({}, { get: (t: Record<string, unknown>, name: string) => (name === '__esModule' ? true : ['tfEmailWrap', 'escapeHtml', 'tfCta'].includes(name) ? (s: string) => s : (t[name] ??= jest.fn().mockResolvedValue(undefined))) }));
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined), notifyUsers: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

const files = new Map<string, Buffer>();
const driver: StorageDriver = {
  name: 'local',
  async put(key, body) { files.set(key, body); },
  async get(key) { const f = files.get(key); return f ? { stream: Readable.from(f), size: f.length } : null; },
  async head(key) { const f = files.get(key); return f ? { size: f.length } : null; },
  async remove(key) { files.delete(key); },
};

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
const id: Record<string, string> = {};
const token: Record<string, string> = {};
async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token[who]}` }, body: body ? JSON.stringify(body) : undefined });
  const text = Buffer.from(await res.arrayBuffer());
  let json: { message?: string; data?: any } = {}; // eslint-disable-line @typescript-eslint/no-explicit-any
  try { json = JSON.parse(text.toString()); } catch { /* a file */ }
  return { status: res.status, body: json, raw: text, type: res.headers.get('content-type') };
}

beforeAll(async () => {
  // These cover the admin/member switch; per-workspace roles have their own test (AUT-347).
  delete process.env.WORKSPACE_ROLES;
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  setStorageForTests(driver);
  const app = express();
  app.use(express.json());
  app.use('/api', apiRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  setStorageForTests(null);
  await flushAuditLogs();
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  files.clear();
  forgetWorkspaceStatus();
  for (const name of ['owner', 'admin', 'solo', 'both']) {
    id[name] = String((await User.create({ email: `${name}@co.test`, name, password: 'Passw0rd!x', mustChangePassword: false, twoFactorEnabled: name === 'owner' }))._id);
  }
  const [gone, stays] = await Organization.create([{ name: 'Gone Co', slug: 'gone', createdBy: id.owner }, { name: 'Stays', slug: 'stays', createdBy: id.both }]);
  id.gone = String(gone._id);
  id.stays = String(stays._id);
  await OrganizationMember.create([
    { organization: id.gone, user: id.owner, role: 'org_admin' },
    { organization: id.gone, user: id.admin, role: 'org_admin' },
    { organization: id.gone, user: id.solo, role: 'org_member' },
    { organization: id.gone, user: id.both, role: 'org_member' },
    { organization: id.stays, user: id.both, role: 'org_admin' },
  ]);
  for (const name of ['owner', 'admin', 'solo', 'both']) token[name] = (await createToken(id[name], id.gone, { name: 't' })).token;
  // A project, an issue under it with an upload, and the same in the other workspace.
  const p = await Project.create({ name: 'App', key: 'APP', lead: id.owner, taskflowOrganizationId: id.gone });
  id.project = String(p._id);
  files.set('spec.pdf', Buffer.from('PDF'));
  id.issue = String(((await Issue.create({ project: p._id, title: 'Spec', key: 'APP-1', description: 'See /api/uploads/spec.pdf', reporter: id.owner, type: 'Task', status: 'o' } as never)) as unknown as { _id: unknown })._id);
  const p2 = await Project.create({ name: 'Other', key: 'OTH', lead: id.both, taskflowOrganizationId: id.stays });
  id.keep = String(((await Issue.create({ project: p2._id, title: 'Keep', key: 'OTH-1', reporter: id.both, type: 'Task', status: 'o' } as never)) as unknown as { _id: unknown })._id);
});

it('exports the whole workspace for its owner only, in the background, with its uploads', async () => {
  expect((await call('admin', 'POST', `/organizations/${id.gone}/exports`)).status).toBe(403);
  const r = await call('owner', 'POST', `/organizations/${id.gone}/exports`);
  expect(r.status).toBe(202);
  // It runs in the background: wait for it.
  let job = await WorkspaceExport.findById(r.body.data._id).lean();
  for (let i = 0; i < 100 && job?.status === 'pending'; i++) {
    await new Promise((ok) => setTimeout(ok, 50));
    job = await WorkspaceExport.findById(r.body.data._id).lean();
  }
  expect(job?.status).toBe('ready');
  expect(job?.records).toBeGreaterThan(3);
  const file = await call('owner', 'GET', `/organizations/${id.gone}/exports/${r.body.data._id}/file`);
  expect([file.status, file.type]).toEqual([200, 'application/zip']);
  const zip = file.raw.toString('latin1');
  for (const name of ['workspace.json', 'data/Project.json', 'data/Issue.json', 'data/OrganizationMember.json', 'uploads/spec.pdf']) expect(zip).toContain(name);
  expect(zip).not.toContain('Keep');
  expect(zip).not.toContain('data/ApiToken.json');
  expect((await call('admin', 'GET', `/organizations/${id.gone}/exports/${r.body.data._id}/file`)).status).toBe(403);
});

it('deletes only after the name, a fresh two-factor code and 30 days; the owner can cancel; then removes everything', async () => {
  const spy = jest.spyOn(twoFactor, 'checkCurrentCode').mockImplementation(async (_u, code) => code === '123456');
  expect((await call('admin', 'POST', `/organizations/${id.gone}/delete`, { confirmName: 'Gone Co', code: '123456' })).status).toBe(403);
  expect((await call('owner', 'POST', `/organizations/${id.gone}/delete`, { confirmName: 'gone', code: '123456' })).status).toBe(400);
  expect((await call('owner', 'POST', `/organizations/${id.gone}/delete`, { confirmName: 'Gone Co', code: '000000' })).status).toBe(401);
  const asked = await call('owner', 'POST', `/organizations/${id.gone}/delete`, { confirmName: 'Gone Co', code: '123456' });
  expect(asked.status).toBe(200);
  expect((await Organization.findById(id.gone).lean())?.status).toBe('archived');
  // Admins can't undo it by restoring; the owner cancels.
  expect((await call('admin', 'PATCH', `/organizations/${id.gone}`, { status: 'active' })).status).toBe(409);
  expect((await call('owner', 'POST', `/organizations/${id.gone}/delete/cancel`)).status).toBe(200);
  expect((await Organization.findById(id.gone).lean())?.status).toBe('active');
  expect((await call('owner', 'POST', `/organizations/${id.gone}/delete`, { confirmName: 'Gone Co', code: '123456' })).status).toBe(200);
  spy.mockRestore();

  // Not yet: within the 30 days nothing goes.
  expect(await purgeDueWorkspaces(new Date(Date.now() + 29 * 86_400_000))).toBe(0);
  expect(await Issue.exists({ _id: id.issue })).not.toBeNull();
  expect(await purgeDueWorkspaces(new Date(Date.now() + 31 * 86_400_000))).toBe(1);
  expect(await Organization.exists({ _id: id.gone })).toBeNull();
  expect(await Project.exists({ _id: id.project })).toBeNull();
  expect(await Issue.exists({ _id: id.issue })).toBeNull();
  expect(files.has('spec.pdf')).toBe(false);
  expect(await ApiToken.countDocuments({ organizationId: id.gone })).toBe(0);
  expect(await OrganizationMember.countDocuments({ organization: id.gone })).toBe(0);
  // The other workspace and every account stay.
  expect(await Issue.exists({ _id: id.keep })).not.toBeNull();
  expect(await User.countDocuments({})).toBe(4);
  await flushAuditLogs();
  expect((await AuditLog.find({ action: /^organization\.delete/ }).sort({ createdAt: 1 }).lean()).map((a) => a.action)).toEqual(['organization.delete_requested', 'organization.delete_cancelled', 'organization.delete_requested', 'organization.deleted']);
});
