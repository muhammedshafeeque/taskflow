/** AUT-75: prioritising issues by drag and drop (one rank order per project, shared by lists, boards and backlog). */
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
import { Issue } from './issue.model';
import { migrateIssueRanksIfNeeded } from '../../migrations/migrateIssueRanks';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
const token: Record<string, string> = {};
let projectId = '';
let otherProjectId = '';
let reporter: mongoose.Types.ObjectId;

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

const ids: Record<string, string> = {};

beforeEach(async () => {
  forgetAccessRules();
  await mongoose.connection.dropDatabase();
  const org = (await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() }))._id;
  const users: Record<string, mongoose.Types.ObjectId> = {};
  for (const name of ['lead', 'viewer']) {
    const u = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false, role: 'user' });
    users[name] = u._id as mongoose.Types.ObjectId;
    await OrganizationMember.create({ organization: org, user: u._id, role: 'org_member', status: 'active' });
    token[name] = (await createToken(String(u._id), String(org), { name: 't' })).token;
  }
  reporter = users.lead;
  const project = await Project.create({ name: 'Task flow', key: 'TF', lead: users.lead, taskflowOrganizationId: org });
  const other = await Project.create({ name: 'Other', key: 'OT', lead: users.lead, taskflowOrganizationId: org });
  projectId = String(project._id);
  otherProjectId = String(other._id);
  await ProjectMember.create([
    { project: project._id, user: users.lead, permissions: ['issue.issue.read', 'issue.issue.update'] },
    { project: project._id, user: users.viewer, permissions: ['issue.issue.read'] },
    { project: other._id, user: users.lead, permissions: ['issue.issue.read', 'issue.issue.update'] },
  ]);
  for (const key of ['TF-1', 'TF-2', 'TF-3', 'TF-4']) {
    ids[key] = String((await Issue.create({ title: key, project: project._id, reporter, key }))._id);
  }
  ids['OT-1'] = String((await Issue.create({ title: 'OT-1', project: other._id, reporter, key: 'OT-1' }))._id);
});

const ranked = async (extra = '') => {
  const res = await call('lead', 'GET', `/issues?project=${projectId}&sort=rank${extra}`);
  expect(res.status).toBe(200);
  return (res.body.data.data as Array<{ key: string }>).map((i) => i.key);
};
const move = (who: string, key: string, body: Record<string, string>) => call(who, 'PUT', `/issues/${ids[key]}/rank`, body);

describe('issue rank (AUT-75)', () => {
  it('puts new issues at the bottom of the project order', async () => {
    expect(await ranked()).toEqual(['TF-1', 'TF-2', 'TF-3', 'TF-4']);
    // The default order is still newest first.
    const res = await call('lead', 'GET', `/issues?project=${projectId}`);
    expect((res.body.data.data as Array<{ key: string }>).map((i) => i.key)).toEqual(['TF-4', 'TF-3', 'TF-2', 'TF-1']);
  });

  it('moves an issue before or after another, or to the top or bottom', async () => {
    expect((await move('lead', 'TF-4', { before: ids['TF-2'] })).status).toBe(200);
    expect(await ranked()).toEqual(['TF-1', 'TF-4', 'TF-2', 'TF-3']);
    await move('lead', 'TF-1', { after: ids['TF-3'] });
    expect(await ranked()).toEqual(['TF-4', 'TF-2', 'TF-3', 'TF-1']);
    await move('lead', 'TF-3', { position: 'top' });
    expect(await ranked()).toEqual(['TF-3', 'TF-4', 'TF-2', 'TF-1']);
    await move('lead', 'TF-3', { position: 'bottom' });
    expect(await ranked()).toEqual(['TF-4', 'TF-2', 'TF-1', 'TF-3']);
  });

  it('keeps one order across filtered views', async () => {
    await Issue.updateMany({ _id: { $in: [ids['TF-1'], ids['TF-3']] } }, { $set: { status: 'Done' } });
    // In the "not Done" view TF-4 is placed before TF-2; the Done issues keep their places around them.
    await move('lead', 'TF-4', { before: ids['TF-2'] });
    expect(await ranked('&status=Backlog')).toEqual(['TF-4', 'TF-2']);
    expect(await ranked()).toEqual(['TF-1', 'TF-4', 'TF-2', 'TF-3']);
  });

  it('renumbers when there is no room left between two issues', async () => {
    await Issue.updateMany({ project: projectId }, { $set: { rank: 5 } }); // all tied
    await move('lead', 'TF-4', { after: ids['TF-1'] });
    const order = await ranked();
    expect(order.indexOf('TF-4')).toBe(order.indexOf('TF-1') + 1);
    // Many moves into the same gap still work.
    for (let i = 0; i < 60; i += 1) {
      const res = await move('lead', i % 2 ? 'TF-3' : 'TF-2', { before: ids['TF-4'] });
      expect(res.status).toBe(200);
    }
    const after = await ranked();
    expect(after[after.indexOf('TF-4') - 1]).toBe('TF-3'); // the last one moved (i = 59)
    expect(after[after.indexOf('TF-4') - 2]).toBe('TF-2');
  });

  it('needs permission to edit issues, and the other issue must be in the same project', async () => {
    expect((await move('viewer', 'TF-4', { position: 'top' })).status).toBe(403);
    const cross = await move('lead', 'TF-4', { before: ids['OT-1'] });
    expect(cross.status).toBe(400);
    expect((await move('lead', 'TF-4', { before: ids['TF-4'] })).status).toBe(400);
    expect((await move('lead', 'TF-4', { position: 'top', before: ids['TF-1'] })).status).toBe(400);
    expect((await move('lead', 'TF-4', {})).status).toBe(400);
    expect(await ranked()).toEqual(['TF-1', 'TF-2', 'TF-3', 'TF-4']);
  });

  it('orders the backlog by rank, and the older backlog-order call swaps places in it', async () => {
    const backlog = async () => {
      const res = await call('lead', 'GET', `/issues?project=${projectId}&sprint=backlog`);
      return (res.body.data.data as Array<{ key: string }>).map((i) => i.key);
    };
    expect(await backlog()).toEqual(['TF-1', 'TF-2', 'TF-3', 'TF-4']);
    const res = await call('lead', 'PUT', '/issues/backlog-order', { issueIds: [ids['TF-3'], ids['TF-1']] });
    expect(res.status).toBe(200);
    expect(await backlog()).toEqual(['TF-3', 'TF-2', 'TF-1', 'TF-4']);
    const denied = await call('viewer', 'PUT', '/issues/backlog-order', { issueIds: [ids['TF-1'], ids['TF-3']] });
    expect(denied.status).toBe(400);
    expect(await backlog()).toEqual(['TF-3', 'TF-2', 'TF-1', 'TF-4']);
    expect(otherProjectId).toBeTruthy();
  });

  it('migration ranks old issues oldest first and keeps the old backlog order', async () => {
    const col = mongoose.connection.collection('issues');
    await col.updateMany({}, { $unset: { rank: '' } });
    const t = (m: number) => new Date(Date.UTC(2026, 0, 1, 0, m));
    await col.updateOne({ _id: new mongoose.Types.ObjectId(ids['TF-1']) }, { $set: { createdAt: t(1), backlogOrder: 1 } });
    await col.updateOne({ _id: new mongoose.Types.ObjectId(ids['TF-2']) }, { $set: { createdAt: t(2), sprint: new mongoose.Types.ObjectId() } });
    await col.updateOne({ _id: new mongoose.Types.ObjectId(ids['TF-3']) }, { $set: { createdAt: t(3), backlogOrder: 0 } });
    await col.updateOne({ _id: new mongoose.Types.ObjectId(ids['TF-4']) }, { $set: { createdAt: t(4), backlogOrder: 2 } });
    const out = await migrateIssueRanksIfNeeded();
    expect(out.issues).toBe(5);
    // Backlog had TF-3, TF-1, TF-4; TF-2 (in a sprint) keeps its slot.
    expect(await ranked()).toEqual(['TF-3', 'TF-2', 'TF-1', 'TF-4']);
    expect((await migrateIssueRanksIfNeeded()).issues).toBe(0);
  });
});
