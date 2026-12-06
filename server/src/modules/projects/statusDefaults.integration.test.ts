/** AUT-72: a project's default status (where new issues start) and its one closed status. */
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
import { forgetAccessRules } from '../auth/accessProfile';
import { Project } from '../projects/project.model';
import { ProjectMember } from '../projects/projectMember.model';
import { Issue } from '../issues/issue.model';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
const token: Record<string, string> = {};
let projectId = '';

async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token[who]}` },
    body: body ? JSON.stringify(body) : undefined,
  });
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
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  forgetAccessRules();
  await mongoose.connection.dropDatabase();
  const org = (await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() }))._id;
  const users: Record<string, mongoose.Types.ObjectId> = {};
  for (const name of ['admin', 'member']) {
    const u = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false, role: 'user' });
    users[name] = u._id as mongoose.Types.ObjectId;
    await OrganizationMember.create({ organization: org, user: u._id, role: 'org_member', status: 'active' });
    token[name] = (await createToken(String(u._id), String(org), { name: 't' })).token;
  }
  const project = await Project.create({
    name: 'Task flow',
    key: 'TSKF',
    lead: users.admin,
    taskflowOrganizationId: org,
    statuses: [
      { id: 'triage', name: 'Triage', order: 0, isClosed: false },
      { id: 'ready', name: 'Ready', order: 1, isClosed: false },
      { id: 'doing', name: 'Doing', order: 2, isClosed: false },
      { id: 'shipped', name: 'Shipped', order: 3, isClosed: true },
    ],
  });
  projectId = String(project._id);
  const issueRights = ['issue.issue.read', 'issue.issue.create'];
  await ProjectMember.create([
    { project: project._id, user: users.admin, permissions: [...issueRights, 'setting.project_setting.read', 'setting.project_setting.update'] },
    { project: project._id, user: users.member, permissions: issueRights },
  ]);
});

const statuses = (closedId: string) =>
  ['triage', 'ready', 'doing', 'shipped'].map((id, order) => ({ id, name: id[0].toUpperCase() + id.slice(1), order, isClosed: id === closedId }));
const newIssue = async (status?: string) =>
  (await call('member', 'POST', '/issues', { title: 'Login fails', project: projectId, ...(status ? { status } : {}) })).body.data;

describe('default and closed status (AUT-72)', () => {
  it('starts new issues in the first open status until a default is chosen', async () => {
    const issue = await newIssue();
    expect(issue.status).toBe('Triage');
    expect(issue.boardColumn).toBe('Triage');
  });

  it('starts new issues in the chosen default status, unless another one is picked', async () => {
    const saved = await call('admin', 'PATCH', `/projects/${projectId}`, { defaultStatusId: 'ready' });
    expect(saved.status).toBe(200);
    expect(saved.body.data.defaultStatusId).toBe('ready');
    expect((await newIssue()).status).toBe('Ready');
    expect((await newIssue('Doing')).status).toBe('Doing');
  });

  it('rejects a default that is not one of the statuses or is the closed status', async () => {
    const unknown = await call('admin', 'PATCH', `/projects/${projectId}`, { defaultStatusId: 'nope' });
    expect(unknown.status).toBe(400);
    const closed = await call('admin', 'PATCH', `/projects/${projectId}`, { defaultStatusId: 'shipped' });
    expect(closed.status).toBe(400);
    expect(closed.body.message).toMatch(/closed status/);
  });

  it('only people who may change project settings can choose it', async () => {
    expect((await call('member', 'PATCH', `/projects/${projectId}`, { defaultStatusId: 'ready' })).status).toBe(403);
  });

  it('saves the closed status with the workflow and falls back when the default stops being open', async () => {
    await call('admin', 'PATCH', `/projects/${projectId}`, { defaultStatusId: 'doing' });
    // "Doing" becomes the closed status: it can't stay the default any more.
    const saved = await call('admin', 'PATCH', `/projects/${projectId}`, { statuses: statuses('doing') });
    expect(saved.status).toBe(200);
    expect(saved.body.data.statuses.filter((s: { isClosed: boolean }) => s.isClosed).map((s: { name: string }) => s.name)).toEqual(['Doing']);
    expect(saved.body.data.defaultStatusId).toBeNull();
    expect((await newIssue()).status).toBe('Triage');
  });

  it('clears the default when its status is removed from the workflow', async () => {
    await call('admin', 'PATCH', `/projects/${projectId}`, { defaultStatusId: 'ready' });
    const without = statuses('shipped').filter((s) => s.id !== 'ready');
    const saved = await call('admin', 'PATCH', `/projects/${projectId}`, { statuses: without });
    expect(saved.body.data.defaultStatusId).toBeNull();
    expect((await newIssue()).status).toBe('Triage');
  });
});
