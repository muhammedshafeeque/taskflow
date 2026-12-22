import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { projectsRoutes } from './projects.routes';
import { errorHandler } from '../../middleware/errorHandler';
import { Role } from '../roles/role.model';
import { User } from '../auth/user.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { createToken } from '../apiTokens/apiToken.service';
import { Project } from './project.model';
import { Issue } from '../issues/issue.model';
import { Sprint } from '../sprints/sprint.model';
import { WorkLog } from '../workLogs/workLog.model';
import { AuditLog } from '../auditLogs/auditLog.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';

jest.mock('../../services/email.service', () => new Proxy({}, { get: (_t, name) => (name === '__esModule' ? true : name === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
const ids: Record<string, string> = {};
const tokens: Record<string, string> = {};

async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens[who]}` },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { success?: boolean; message?: string; data?: any } };
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/api/projects', projectsRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await flushAuditLogs();
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  const role = await Role.create({ name: 'Project creator', permissions: [TASK_FLOW_PERMISSIONS.PROJECT.PROJECT.CREATE] });
  const owner = await User.create({ email: 'owner@example.com', name: 'owner', password: 'Passw0rd!x', mustChangePassword: false });
  const org = await Organization.create({ name: 'Co', slug: 'co', createdBy: owner._id });
  for (const name of ['lead', 'outsider']) {
    const u = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false, roleId: role._id });
    ids[name] = String(u._id);
    await OrganizationMember.create({ organization: org._id, user: u._id, role: 'org_member', status: 'active' });
    tokens[name] = (await createToken(ids[name], String(org._id), { name: 't' })).token;
  }
});

async function makeProject(key: string) {
  const res = await call('lead', 'POST', '/projects', { name: `Project ${key}`, key, lead: ids.lead });
  expect(res.status).toBe(201);
  return String(res.body.data._id);
}

describe('archive and restore a project (AUT-122)', () => {
  it('archives and restores with settings permission, audited, and lists hide archived projects by default', async () => {
    const live = await makeProject('LIVE');
    const old = await makeProject('OLD');

    // Not a member: no settings permission.
    expect((await call('outsider', 'POST', `/projects/${old}/archive`)).status).toBe(403);

    const archived = await call('lead', 'POST', `/projects/${old}/archive`);
    expect(archived.status).toBe(200);
    expect(archived.body.data).toEqual(expect.objectContaining({ archived: true, archivedBy: ids.lead }));

    const list = await call('lead', 'GET', '/projects?limit=100');
    expect(list.body.data.data.map((p: { _id: string }) => p._id)).toEqual([live]);
    expect(list.body.data.archivedTotal).toBe(1);
    const all = await call('lead', 'GET', '/projects?limit=100&archived=include');
    expect(all.body.data.data.map((p: { key: string }) => p.key).sort()).toEqual(['LIVE', 'OLD']);
    const only = await call('lead', 'GET', '/projects?limit=100&archived=only');
    expect(only.body.data.data.map((p: { key: string }) => p.key)).toEqual(['OLD']);

    // Still readable, and the client learns it is archived.
    expect((await call('lead', 'GET', `/projects/${old}`)).body.data.archived).toBe(true);
    expect((await call('lead', 'GET', `/projects/${old}/my-permissions`)).body.data.archived).toBe(true);

    const restored = await call('lead', 'POST', `/projects/${old}/restore`);
    expect(restored.status).toBe(200);
    expect(restored.body.data).toEqual(expect.objectContaining({ archived: false, archivedAt: null }));
    expect((await call('lead', 'GET', '/projects?limit=100')).body.data.data).toHaveLength(2);

    await flushAuditLogs();
    const actions = (await AuditLog.find({ resourceId: old }).sort({ createdAt: 1 }).lean()).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(['project.archived', 'project.restored']));
  });

  it('an archived project is read-only: no settings changes, issues, sprints or work logs', async () => {
    const projectId = await makeProject('RO');
    const issue = await Issue.create({ project: projectId, key: 'RO-1', title: 'Before', type: 'Task', status: 'Todo', priority: 'Medium', reporter: ids.lead });
    expect((await call('lead', 'POST', `/projects/${projectId}/archive`)).status).toBe(200);

    const patch = await call('lead', 'PATCH', `/projects/${projectId}`, { name: 'Renamed' });
    expect(patch.status).toBe(409);
    expect(patch.body.message).toMatch(/archived and read-only/);

    await expect(Issue.create({ project: projectId, key: 'RO-2', title: 'New', type: 'Task', status: 'Todo', priority: 'Medium', reporter: ids.lead })).rejects.toMatchObject({ statusCode: 409 });
    await expect(Sprint.create({ name: 'S1', project: projectId, board: new mongoose.Types.ObjectId() })).rejects.toMatchObject({ statusCode: 409 });
    await expect(WorkLog.create({ issue: issue._id, author: ids.lead, minutesSpent: 30, date: new Date() })).rejects.toMatchObject({ statusCode: 409 });

    // Restore is allowed on an archived project, and work can start again.
    expect((await call('lead', 'POST', `/projects/${projectId}/restore`)).status).toBe(200);
    await expect(WorkLog.create({ issue: issue._id, author: ids.lead, minutesSpent: 30, date: new Date() })).resolves.toBeTruthy();
    expect((await Project.findById(projectId).lean())?.archived).toBe(false);
  });
});
