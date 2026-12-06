/** AUT-70: a comment someone posts on an issue can always be read back by them (posting implies reading, see IMPLIED_PERMISSIONS). */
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
import { notifyProjectRefresh } from '../../websocket';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../websocket', () => ({ ...jest.requireActual('../../websocket'), notifyProjectRefresh: jest.fn() }));
const refreshed = notifyProjectRefresh as jest.Mock;
jest.setTimeout(180_000);

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
const token: Record<string, string> = {};
let issueId = '';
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
  for (const name of ['lead', 'writer', 'reader', 'outsider']) {
    const u = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false, role: 'user' });
    users[name] = u._id as mongoose.Types.ObjectId;
    await OrganizationMember.create({ organization: org, user: u._id, role: 'org_member', status: 'active' });
    token[name] = (await createToken(String(u._id), String(org), { name: 't' })).token;
  }
  const project = await Project.create({ name: 'Task flow', key: 'TSKF', lead: users.lead, taskflowOrganizationId: org });
  projectId = String(project._id);
  refreshed.mockClear();
  // writer may post comments but was never given "read"; reader may only read; outsider has no comment rights.
  await ProjectMember.create([
    { project: project._id, user: users.writer, permissions: ['issue.issue.read', 'issue.comment.create'] },
    { project: project._id, user: users.reader, permissions: ['issue.issue.read', 'issue.comment.read'] },
    { project: project._id, user: users.outsider, permissions: ['issue.issue.read'] },
  ]);
  issueId = String((await Issue.create({ title: 'Login fails', project: project._id, reporter: users.lead, key: 'TSKF-1' }))._id);
});

it('shows a posted comment to its author even when their role only grants posting', async () => {
  const posted = await call('writer', 'POST', `/issues/${issueId}/comments`, { body: '<p>Seen on staging too</p>' });
  expect(posted.status).toBe(201);
  expect(posted.body.data.author.name).toBe('writer');
  // Everyone with the issue open is told to refresh, so the new comment shows without a reload.
  expect(refreshed).toHaveBeenCalledWith(projectId);

  const listed = await call('writer', 'GET', `/issues/${issueId}/comments?page=1&limit=50`);
  expect(listed.status).toBe(200);
  expect(listed.body.data.total).toBe(1);
  expect(listed.body.data.data[0].body).toBe('<p>Seen on staging too</p>');

  // Readers see it; people without any comment right still can't.
  expect((await call('reader', 'GET', `/issues/${issueId}/comments`)).body.data.total).toBe(1);
  expect((await call('reader', 'POST', `/issues/${issueId}/comments`, { body: '<p>me too</p>' })).status).toBe(403);
  expect((await call('outsider', 'GET', `/issues/${issueId}/comments`)).status).toBe(403);
});

it('pages through long threads newest first', async () => {
  for (let i = 1; i <= 3; i++) {
    await call('writer', 'POST', `/issues/${issueId}/comments`, { body: `<p>note ${i}</p>` });
    await new Promise((r) => setTimeout(r, 5));
  }
  const first = await call('writer', 'GET', `/issues/${issueId}/comments?page=1&limit=2`);
  expect(first.body.data.total).toBe(3);
  expect(first.body.data.data.map((c: { body: string }) => c.body)).toEqual(['<p>note 3</p>', '<p>note 2</p>']);
  const second = await call('writer', 'GET', `/issues/${issueId}/comments?page=2&limit=2`);
  expect(second.body.data.data.map((c: { body: string }) => c.body)).toEqual(['<p>note 1</p>']);
});
