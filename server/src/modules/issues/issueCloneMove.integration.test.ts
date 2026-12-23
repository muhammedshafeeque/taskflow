/**
 * Clone an issue and move an issue to another project (AUT-125) over real HTTP and MCP.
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
import { Issue } from './issue.model';
import { IssueLink } from './issueLink.model';
import { Sprint } from '../sprints/sprint.model';
import { Attachment } from '../attachments/attachment.model';
import { Watcher } from '../watchers/watcher.model';
import { Comment } from '../comments/comment.model';
import { IssueHistory } from './issueHistory.model';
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

async function mcp(token: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(`${base}/api/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = (await res.json()) as { result?: { content: Array<{ text: string }>; isError?: boolean } };
  const text = body.result?.content?.[0]?.text ?? '';
  return { isError: Boolean(body.result?.isError), data: JSON.parse(text.startsWith('{') || text.startsWith('[') ? text : 'null'), text };
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.MCP_LOOPBACK_URL = `${base}/api`;

  const [ana, ben] = await User.create([
    { email: 'ana@example.com', name: 'Ana', mustChangePassword: false },
    { email: 'ben@example.com', name: 'Ben', mustChangePassword: false },
  ]);
  const org = await Organization.create({ name: 'Studio', slug: 'studio', createdBy: ana._id });
  await OrganizationMember.create([ana, ben].map((u) => ({ organization: org._id, user: u._id, role: 'org_member', status: 'active' })));
  const [app1, ops, closed] = await Project.create([
    {
      name: 'App',
      key: 'APP',
      lead: ana._id,
      taskflowOrganizationId: org._id,
      customFields: [{ id: 'cf-team', key: 'team', label: 'Team', fieldType: 'text', required: false, order: 0 }],
    },
    {
      name: 'Ops',
      key: 'OPS',
      lead: ana._id,
      taskflowOrganizationId: org._id,
      statuses: [
        { id: 'new', name: 'New', order: 0, isClosed: false },
        { id: 'doing', name: 'Doing', order: 1, isClosed: false },
        { id: 'done', name: 'Done', order: 2, isClosed: true },
      ],
      customFields: [{ id: 'cf-squad', key: 'team', label: 'Team', fieldType: 'text', required: false, order: 0 }],
    },
    { name: 'Closed off', key: 'NOP', lead: ana._id, taskflowOrganizationId: org._id },
  ]);
  for (const p of [app1, ops, closed]) await createDefaultDesignations(String(p._id));
  for (const p of [app1, ops]) await ensureUserIsDefaultProjectMember(String(p._id), String(ana._id));
  await ensureUserIsDefaultProjectMember(String(app1._id), String(ben._id));
  Object.assign(id, { app: String(app1._id), ops: String(ops._id), nop: String(closed._id), ana: String(ana._id), ben: String(ben._id) });
  t.ana = (await createToken(String(ana._id), String(org._id), { name: 'a' })).token;
  t.ben = (await createToken(String(ben._id), String(org._id), { name: 'b' })).token;

  const board = await req(t.ana, 'POST', '/sprints', { name: 'Done sprint', project: id.app });
  await Sprint.updateOne({ _id: board.body.data._id }, { $set: { status: 'completed' } });
  const open = await req(t.ana, 'POST', '/sprints', { name: 'Open sprint', project: id.app });
  Object.assign(id, { doneSprint: board.body.data._id, openSprint: open.body.data._id });

  const parent = await req(t.ana, 'POST', '/issues', {
    project: id.app,
    title: 'Login page',
    status: 'In Progress',
    type: 'Story',
    labels: ['web'],
    sprint: id.doneSprint,
    customFieldValues: { 'cf-team': 'Blue' },
  });
  id.parent = parent.body.data._id;
  id.parentKey = parent.body.data.key;
  await Issue.updateOne({ _id: id.parent }, { $set: { checklist: [{ id: 'c1', text: 'Copy', done: true }] } });
  const child = await req(t.ana, 'POST', '/issues', { project: id.app, title: 'Login button', parent: id.parent, sprint: id.openSprint });
  id.child = child.body.data._id;
  const other = await req(t.ana, 'POST', '/issues', { project: id.app, title: 'Other' });
  id.other = other.body.data._id;
  await req(t.ana, 'POST', `/issues/${id.parent}/links`, { targetIssueId: id.other, linkType: 'blocks' });
  await Attachment.create({ issue: id.parent, url: '/api/uploads/a.png', originalName: 'a.png', mimeType: 'image/png', size: 3, uploadedBy: ana._id });
  await Watcher.create({ issue: id.parent, user: ben._id });
});

afterAll(async () => {
  if (server) await new Promise((r) => server.close(r));
  await flushAuditLogs();
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('clone', () => {
  it('copies only the issue by default, linked to the original, in the default status, never into a completed sprint', async () => {
    const res = await req(t.ana, 'POST', `/issues/${id.parent}/clone`, {});
    expect(res.status).toBe(201);
    expect(res.body.data.cloned).toBe(1);
    const copy = await Issue.findById(res.body.data._id).lean();
    expect(copy).toMatchObject({ title: 'Login page', type: 'Story', status: 'Backlog', labels: [], checklist: [] });
    expect(copy!.sprint).toBeUndefined();
    expect(copy!.customFieldValues).toEqual({ 'cf-team': 'Blue' });
    expect(await IssueLink.exists({ sourceIssue: copy!._id, targetIssue: id.parent, linkType: 'clones' })).toBeTruthy();
    expect(await Issue.countDocuments({ parent: copy!._id })).toBe(0);
    const history = await req(t.ana, 'GET', `/issues/${copy!._id}/history`);
    expect(JSON.stringify(history.body.data)).toContain(id.parentKey);
  });

  it('copies subtasks, checklist, labels, links, attachments and watchers when asked', async () => {
    const res = await req(t.ana, 'POST', `/issues/${id.parent}/clone`, {
      title: 'Login page (v2)',
      subtasks: true,
      checklist: true,
      labels: true,
      links: true,
      attachments: true,
      watchers: true,
    });
    expect(res.body.data.cloned).toBe(2);
    const copy = await Issue.findById(res.body.data._id).lean();
    expect(copy).toMatchObject({ title: 'Login page (v2)', labels: ['web'] });
    expect(copy!.checklist).toEqual([expect.objectContaining({ text: 'Copy', done: false })]);
    const sub = await Issue.findOne({ parent: copy!._id }).lean();
    expect(sub).toMatchObject({ title: 'Login button' });
    expect(String(sub!.sprint)).toBe(id.openSprint);
    expect(await IssueLink.exists({ sourceIssue: copy!._id, targetIssue: id.other, linkType: 'blocks' })).toBeTruthy();
    expect(await Attachment.countDocuments({ issue: copy!._id })).toBe(1);
    expect(await Watcher.exists({ issue: copy!._id, user: id.ben })).toBeTruthy();
  });

  it('works through MCP', async () => {
    const res = await mcp(t.ana, 'clone_issue', { issue: id.parentKey, title: 'From Claude' });
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({ cloned: 1 });
  });
});

describe('move', () => {
  it('previews the mapping by name and lists what has no match', async () => {
    const res = await req(t.ana, 'GET', `/issues/${id.parent}/move-preview?project=OPS`);
    expect(res.status).toBe(200);
    expect(res.body.data.issueCount).toBe(2);
    expect(res.body.data.statuses).toEqual(expect.arrayContaining([{ from: 'In Progress', to: null }]));
    expect(res.body.data.customFields).toEqual([expect.objectContaining({ id: 'cf-team', to: 'cf-squad' })]);
  });

  it('needs create in the target and delete here, and a target value for each status', async () => {
    expect((await req(t.ana, 'POST', `/issues/${id.parent}/move`, { project: 'NOP' })).status).toBe(403);
    expect((await req(t.ben, 'POST', `/issues/${id.parent}/move`, { project: 'OPS' })).status).toBe(403);
    const unmapped = await req(t.ana, 'POST', `/issues/${id.parent}/move`, { project: 'OPS' });
    expect(unmapped.status).toBe(400);
    expect(unmapped.body.message).toMatch(/status in OPS for "In Progress"/);
  });

  it('moves the issue with its subtasks, keeps comments and links, and the old key still finds it', async () => {
    await Comment.create({ issue: id.parent, author: id.ana, body: 'Keep me' });
    const commentsBefore = await Comment.countDocuments({ issue: id.parent });
    expect(commentsBefore).toBe(1);
    const res = await req(t.ana, 'POST', `/issues/${id.parent}/move`, { project: 'OPS', statusMap: { 'In Progress': 'Doing', Backlog: 'New' } });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ moved: 2, previousKey: id.parentKey, project: { key: 'OPS' } });
    expect(res.body.data.key).toMatch(/^OPS-\d+$/);

    const moved = await Issue.findById(id.parent).lean();
    expect(moved).toMatchObject({ key: res.body.data.key, status: 'Doing', boardColumn: 'Doing' });
    expect(String(moved!.project)).toBe(id.ops);
    expect(moved!.sprint).toBeUndefined();
    expect(moved!.customFieldValues).toEqual({ 'cf-squad': 'Blue' });
    const child = await Issue.findById(id.child).lean();
    expect(String(child!.project)).toBe(id.ops);
    expect(String(child!.parent)).toBe(id.parent);
    expect(child!.key).toMatch(/^OPS-/);
    expect(await Comment.countDocuments({ issue: id.parent })).toBe(commentsBefore);
    expect(await IssueLink.exists({ sourceIssue: id.parent, targetIssue: id.other })).toBeTruthy();
    expect(await IssueHistory.exists({ issue: id.parent, field: 'project', toValue: 'OPS' })).toBeTruthy();

    const byOldKey = await req(t.ana, 'GET', `/issues/by-key?project=${id.app}&key=${id.parentKey}`);
    expect(byOldKey.status).toBe(200);
    expect(byOldKey.body.data).toMatchObject({ _id: id.parent, key: res.body.data.key, movedFrom: id.parentKey });
    // Someone who can't see the target project doesn't learn about it.
    expect((await req(t.ben, 'GET', `/issues/by-key?project=${id.app}&key=${id.parentKey}`)).status).toBe(404);
    const viaMcp = await mcp(t.ana, 'get_issue', { issue: id.parentKey });
    expect(viaMcp.isError).toBe(false);
    expect(viaMcp.text).toContain(res.body.data.key);
  });

  it('previews and moves through MCP', async () => {
    const preview = await mcp(t.ana, 'move_issue', { issue: id.other, project: 'OPS' });
    expect(preview.data.preview.statuses).toEqual([{ from: 'Backlog', to: null }]);
    const moved = await mcp(t.ana, 'move_issue', { issue: id.other, project: 'OPS', statusMap: { Backlog: 'New' }, confirm: true });
    expect(moved.isError).toBe(false);
    expect(moved.data).toMatchObject({ moved: 1, project: { key: 'OPS' } });
  });
});
