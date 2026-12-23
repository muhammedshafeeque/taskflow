/**
 * Board WIP limits and swimlanes (AUT-124) over real HTTP: column limits are saved and checked when a card is
 * moved on a board (refused in "enforce" mode, a warning in "log" mode), and each person keeps their own
 * swimlane choice and collapsed lanes over the board's default.
 */
import http from 'http';
import type { AddressInfo } from 'net';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

process.env.PA_API_URL = 'off';
process.env.PA_DEFAULT_ORG_ID = '';

import app from '../../app';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { User } from '../auth/user.model';
import { Project } from '../projects/project.model';
import { Issue } from '../issues/issue.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { createToken } from '../apiTokens/apiToken.service';
import { createDefaultDesignations } from '../projects/projectDesignation.service';
import { ensureUserIsDefaultProjectMember } from '../projects/projectInvitations.service';

jest.setTimeout(180_000);

let mongo: MongoMemoryServer;
let server: http.Server;
let base = '';
const t: Record<string, string> = {};
const id: Record<string, string> = {};

type Json = { success?: boolean; message?: string; data?: any }; // eslint-disable-line @typescript-eslint/no-explicit-any
async function req(token: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: Json }> {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Json };
}

const columns = (inProgressMax: number | null, todoMin: number | null = null) => [
  { name: 'Backlog', statusId: 'Backlog', visibleStatuses: ['Backlog'], order: 0 },
  { name: 'Todo', statusId: 'Todo', visibleStatuses: ['Todo'], order: 1, wipMin: todoMin },
  { name: 'In Progress', statusId: 'In Progress', visibleStatuses: ['In Progress'], order: 2, wipMax: inProgressMax },
  { name: 'Done', statusId: 'Done', visibleStatuses: ['Done'], order: 3 },
];

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const [ana, ben, out] = await User.create([
    { email: 'ana@example.com', name: 'Ana', mustChangePassword: false },
    { email: 'ben@example.com', name: 'Ben', mustChangePassword: false },
    { email: 'out@example.com', name: 'Out', mustChangePassword: false },
  ]);
  const org = await Organization.create({ name: 'Studio', slug: 'studio', createdBy: ana._id });
  await OrganizationMember.create([ana, ben, out].map((u) => ({ organization: org._id, user: u._id, role: 'org_member', status: 'active' })));
  const proj = await Project.create({ name: 'App', key: 'APP', lead: ana._id, taskflowOrganizationId: org._id });
  await createDefaultDesignations(String(proj._id));
  for (const u of [ana, ben]) await ensureUserIsDefaultProjectMember(String(proj._id), String(u._id));
  Object.assign(id, { app: String(proj._id), ana: String(ana._id) });
  t.ana = (await createToken(String(ana._id), String(org._id), { name: 'a' })).token;
  t.ben = (await createToken(String(ben._id), String(org._id), { name: 'b' })).token;
  t.out = (await createToken(String(out._id), String(org._id), { name: 'o' })).token;

  const fields = { reporter: ana._id, project: proj._id, type: 'Task' };
  const made = await Issue.create([
    { ...fields, title: 'One', key: 'APP-1', status: 'In Progress' },
    { ...fields, title: 'Two', key: 'APP-2', status: 'In Progress' },
    { ...fields, title: 'Three', key: 'APP-3', status: 'Todo' },
    { ...fields, title: 'Four', key: 'APP-4', status: 'Todo' },
  ]);
  made.forEach((m, i) => (id[`i${i + 1}`] = String(m._id)));
});

afterAll(async () => {
  if (server) await new Promise((r) => server.close(r));
  await flushAuditLogs();
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('WIP limits', () => {
  it('saves a minimum and maximum per column and refuses a minimum above the maximum', async () => {
    const board = await req(t.ana, 'POST', '/boards', { name: 'Flow', type: 'Kanban', project: id.app, columns: columns(2, 1), swimlane: 'assignee' });
    expect(board.status).toBe(201);
    id.board = board.body.data._id;
    expect(board.body.data.swimlane).toBe('assignee');
    expect(board.body.data.columns.find((c: { name: string }) => c.name === 'In Progress').wipMax).toBe(2);
    expect(board.body.data.columns.find((c: { name: string }) => c.name === 'Todo').wipMin).toBe(1);

    const bad = await req(t.ana, 'PATCH', `/boards/${id.board}`, {
      columns: [{ name: 'Todo', statusId: 'Todo', order: 0, wipMin: 5, wipMax: 2 }],
    });
    expect(bad.status).toBe(400);
  });

  it('refuses a move into a full column on the board when the project enforces its rules', async () => {
    const res = await req(t.ana, 'PATCH', `/issues/${id.i3}`, { status: 'In Progress', wipBoard: id.board });
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/"In Progress" is at its limit of 2/);
    expect((await Issue.findById(id.i3))!.status).toBe('Todo');

    // Moves made elsewhere (no board) and moves within limits are not affected.
    const elsewhere = await req(t.ana, 'PATCH', `/issues/${id.i4}`, { status: 'Done', wipBoard: id.board });
    expect(elsewhere.status).toBe(200);
    expect(elsewhere.body.data.wipWarning).toBeUndefined();
  });

  it('lets the move through with a warning in "log" mode', async () => {
    await Project.updateOne({ _id: id.app }, { $set: { rulesEnforcementMode: 'log' } });
    const res = await req(t.ana, 'PATCH', `/issues/${id.i3}`, { status: 'In Progress', wipBoard: id.board });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('In Progress');
    expect(res.body.data.wipWarning).toEqual({ board: 'Flow', column: 'In Progress', limit: 2, count: 3 });
  });

  it('counts only the moved issue’s sprint on a Scrum board', async () => {
    await Project.updateOne({ _id: id.app }, { $set: { rulesEnforcementMode: 'enforce' } });
    const sprint = await req(t.ana, 'POST', '/sprints', { name: 'S1', project: id.app });
    const scrumId = sprint.body.data.board._id;
    await req(t.ana, 'PATCH', `/boards/${scrumId}`, { columns: columns(1) });
    // Three issues are already In Progress, but none of them are in this sprint.
    await Issue.updateOne({ _id: id.i4 }, { $set: { sprint: sprint.body.data._id, status: 'Todo' } });
    expect((await req(t.ana, 'PATCH', `/issues/${id.i4}`, { status: 'In Progress', wipBoard: scrumId })).status).toBe(200);
  });
});

describe('swimlanes', () => {
  it('keeps each person’s own choice over the board default, and their collapsed lanes', async () => {
    const first = await req(t.ben, 'GET', `/boards/${id.board}/view`);
    expect(first.body.data).toEqual({ swimlane: 'assignee', boardSwimlane: 'assignee', mine: null, collapsedLanes: [] });

    const mine = await req(t.ben, 'PUT', `/boards/${id.board}/view`, { swimlane: 'priority', collapsedLanes: ['High', 'High'] });
    expect(mine.body.data).toEqual({ swimlane: 'priority', boardSwimlane: 'assignee', mine: 'priority', collapsedLanes: ['High'] });
    expect((await req(t.ana, 'GET', `/boards/${id.board}/view`)).body.data.swimlane).toBe('assignee');

    // The board default changes for those who follow it; back to "board default" with null.
    await req(t.ana, 'PATCH', `/boards/${id.board}`, { swimlane: 'parent' });
    expect((await req(t.ana, 'GET', `/boards/${id.board}/view`)).body.data.swimlane).toBe('parent');
    const reset = await req(t.ben, 'PUT', `/boards/${id.board}/view`, { swimlane: null });
    expect(reset.body.data).toMatchObject({ swimlane: 'parent', mine: null, collapsedLanes: ['High'] });

    expect((await req(t.ben, 'PUT', `/boards/${id.board}/view`, { swimlane: 'epic' })).status).toBe(400);
  });

  it('keeps non-members out', async () => {
    expect((await req(t.out, 'GET', `/boards/${id.board}/view`)).status).toBe(403);
    expect((await req(t.out, 'PUT', `/boards/${id.board}/view`, { swimlane: 'none' })).status).toBe(403);
  });
});
