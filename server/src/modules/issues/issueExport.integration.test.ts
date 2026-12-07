/** AUT-84: Export downloads exactly the issues the list shows, for every list filter. */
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
import { exportIssuesQuerySchema, listIssuesQuerySchema } from './issue.validation';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let token = '';
let projectId = '';
let me = '';
const sprintA = new mongoose.Types.ObjectId();
const sprintB = new mongoose.Types.ObjectId();
const milestone = new mongoose.Types.ObjectId();

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/api', apiRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  forgetAccessRules();
  const org = (await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() }))._id;
  const u = await User.create({ email: 'lead@example.com', name: 'Lead', password: 'Passw0rd!x', mustChangePassword: false, role: 'user' });
  me = String(u._id);
  await OrganizationMember.create({ organization: org, user: u._id, role: 'org_member', status: 'active' });
  token = (await createToken(me, String(org), { name: 't' })).token;
  const project = await Project.create({ name: 'Task flow', key: 'TF', lead: u._id, taskflowOrganizationId: org });
  projectId = String(project._id);
  await ProjectMember.create({ project: project._id, user: u._id, permissions: ['issue.issue.read'] });
  const common = { project: project._id, reporter: u._id };
  await Issue.create([
    { ...common, key: 'TF-1', title: 'Open in A', status: 'To Do', sprint: sprintA, assignee: u._id, fixVersion: ['v1'] },
    { ...common, key: 'TF-2', title: 'Done in A', status: 'Done', sprint: sprintA, assignee: u._id },
    { ...common, key: 'TF-3', title: 'Open in B', status: 'In Progress', sprint: sprintB, milestone, dueDate: new Date('2020-01-01') },
    { ...common, key: 'TF-4', title: 'Backlog', status: 'To Do' },
  ]);
});

afterAll(async () => {
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});

async function listKeys(query: string): Promise<string[]> {
  const res = await fetch(`${base}/api/issues?project=${projectId}&limit=100&${query}`, { headers: { Authorization: `Bearer ${token}` } });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { data: { data: Array<{ key: string }> } };
  return body.data.data.map((i) => i.key).sort();
}

async function exportKeys(query: string): Promise<string[]> {
  const res = await fetch(`${base}/api/issues/export?project=${projectId}&${query}`, { headers: { Authorization: `Bearer ${token}` } });
  expect(res.status).toBe(200);
  const ExcelJS = await import('exceljs');
  const book = new ExcelJS.Workbook();
  await book.xlsx.load((await res.arrayBuffer()) as never);
  const keys: string[] = [];
  book.getWorksheet('Issues')!.eachRow((row, n) => {
    if (n > 1) keys.push(String(row.getCell(1).value));
  });
  return keys.sort();
}

describe('issue export matches the list (AUT-84)', () => {
  it('accepts every filter the list accepts', () => {
    const listKeysOf = Object.keys(listIssuesQuerySchema.shape.query.shape).filter((k) => k !== 'page' && k !== 'limit');
    const exportKeysOf = Object.keys(exportIssuesQuerySchema.shape.query.shape);
    expect(listKeysOf.filter((k) => !exportKeysOf.includes(k))).toEqual([]);
  });

  it.each([
    ['Open tab', 'statusExclude=Done,Closed', ['TF-1', 'TF-3', 'TF-4']],
    ['My tab', `statusExclude=Done&assignee=${'ME'}`, ['TF-1']],
    ['sprint', `sprint=${sprintA}`, ['TF-1', 'TF-2']],
    ['milestone', `milestone=${milestone}`, ['TF-3']],
    ['fix version', 'fixVersion=v1', ['TF-1']],
    ['overdue', 'dueDate=overdue', ['TF-3']],
    ['unassigned', 'unassigned=true', ['TF-3', 'TF-4']],
  ])('%s', async (_name, rawQuery, expected) => {
    const query = rawQuery.replace('ME', me);
    const shown = await listKeys(query);
    expect(shown).toEqual(expected);
    expect(await exportKeys(query)).toEqual(shown);
  });
});
