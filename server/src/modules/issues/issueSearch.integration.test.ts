/** AUT-74: searching the issue list by ticket number, title, description and comments. */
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
import { Comment } from '../comments/comment.model';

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

const ids: Record<string, string> = {};

beforeEach(async () => {
  forgetAccessRules();
  await mongoose.connection.dropDatabase();
  const org = (await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() }))._id;
  const users: Record<string, mongoose.Types.ObjectId> = {};
  for (const name of ['lead', 'guest']) {
    const u = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false, role: 'user' });
    users[name] = u._id as mongoose.Types.ObjectId;
    await OrganizationMember.create({ organization: org, user: u._id, role: 'org_member', status: 'active' });
    token[name] = (await createToken(String(u._id), String(org), { name: 't' })).token;
  }
  const project = await Project.create({ name: 'Task flow', key: 'TSKF', lead: users.lead, taskflowOrganizationId: org });
  projectId = String(project._id);
  // guest sees issues but not comments.
  await ProjectMember.create([
    { project: project._id, user: users.lead, permissions: ['issue.issue.read', 'issue.comment.read'] },
    { project: project._id, user: users.guest, permissions: ['issue.issue.read'] },
  ]);
  const make = async (key: string, title: string, description = '') =>
    (ids[key] = String((await Issue.create({ title, description, project: project._id, reporter: users.lead, key }))._id));
  await make('TSKF-42', 'Login fails on Safari');
  await make('TSKF-7', 'Export to Excel', '<p>Columns are <strong>misaligned</strong> in the sheet</p>');
  await make('TSKF-8', 'Dark mode', '<p class="callout">Needs new tokens</p>');
  await make('TSKF-9', 'Billing page');
  await Comment.create({ issue: ids['TSKF-9'], author: users.lead, body: '<p>Customer says the <em>invoice total</em> is wrong</p>' });
});

const search = async (who: string, q: string, extra = '') => {
  const res = await call(who, 'GET', `/issues?project=${projectId}&q=${encodeURIComponent(q)}${extra}`);
  expect(res.status).toBe(200);
  return (res.body.data.data as Array<{ key: string }>).map((i) => i.key).sort();
};

describe('issue list search (AUT-74)', () => {
  it('finds issues by ticket number, with or without the project key or #', async () => {
    expect(await search('lead', 'TSKF-42')).toEqual(['TSKF-42']);
    expect(await search('lead', '42')).toEqual(['TSKF-42']);
    expect(await search('lead', '#42')).toEqual(['TSKF-42']);
    expect(await search('lead', 'tskf-7')).toEqual(['TSKF-7']);
  });

  it('finds the exact ticket for a number, and only the ticket for #number', async () => {
    await Issue.create({ title: 'Upgrade to v7 of the SDK', project: projectId, reporter: new mongoose.Types.ObjectId(), key: 'TSKF-77' });
    // "7" is ticket 7 or text with a 7 in it, never just any key containing 7.
    expect(await search('lead', '7')).toEqual(['TSKF-7', 'TSKF-77']);
    expect(await search('lead', '#7')).toEqual(['TSKF-7']);
  });

  it('finds issues by title and description text, case ignored', async () => {
    expect(await search('lead', 'safari')).toEqual(['TSKF-42']);
    expect(await search('lead', 'MISALIGNED')).toEqual(['TSKF-7']);
  });

  it('matches the words in a description, not its HTML tags or attributes', async () => {
    expect(await search('lead', 'strong')).toEqual([]);
    expect(await search('lead', 'callout')).toEqual([]);
    expect(await search('lead', 'new tokens')).toEqual(['TSKF-8']);
  });

  it('finds issues by comment text for people who may read comments', async () => {
    expect(await search('lead', 'invoice total')).toEqual(['TSKF-9']);
  });

  it('never matches comments someone may not read', async () => {
    expect(await search('guest', 'invoice total')).toEqual([]);
    expect(await search('guest', 'Billing')).toEqual(['TSKF-9']);
  });

  it('works with other filters and treats the text literally', async () => {
    expect(await search('lead', 'login', '&type=Bug')).toEqual([]);
    expect(await search('lead', 'a.*b')).toEqual([]);
    expect(await search('lead', '   ')).toHaveLength(4);
  });
});
