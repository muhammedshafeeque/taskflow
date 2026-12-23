/**
 * Original, logged and remaining time per issue, roll-ups and the sprint hours burndown (AUT-127), over HTTP and MCP.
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
import { Sprint } from '../sprints/sprint.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { createToken } from '../apiTokens/apiToken.service';
import { createDefaultDesignations } from '../projects/projectDesignation.service';
import { ensureUserIsDefaultProjectMember } from '../projects/projectInvitations.service';
import { ProjectMember } from '../projects/projectMember.model';
import { ALL_PROJECT_PERMISSIONS } from '../../shared/constants/permissions';

jest.setTimeout(180_000);

let mongo: MongoMemoryServer;
let server: http.Server;
let base = '';
let token = '';
let projectId = '';

type Json = { success?: boolean; message?: string; data?: any }; // eslint-disable-line @typescript-eslint/no-explicit-any
async function req(method: string, path: string, body?: unknown): Promise<{ status: number; body: Json }> {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Json };
}

async function mcp(name: string, args: Record<string, unknown>) {
  const res = await fetch(`${base}/api/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = (await res.json()) as { result?: { content: Array<{ text: string }>; isError?: boolean } };
  const text = body.result?.content?.[0]?.text ?? '';
  return { isError: Boolean(body.result?.isError), data: JSON.parse(text.startsWith('{') || text.startsWith('[') ? text : 'null'), text };
}

const today = () => new Date().toISOString().slice(0, 10);
async function issue(title: string, extra: Record<string, unknown> = {}) {
  const res = await req('POST', '/issues', { project: projectId, title, type: 'Task', status: 'Todo', priority: 'Medium', ...extra });
  expect(res.status).toBe(201);
  return String(res.body.data._id);
}
const log = (issueId: string, minutes: number, extra: Record<string, unknown> = {}, date = today()) =>
  req('POST', `/issues/${issueId}/work-logs`, { minutesSpent: minutes, date, ...extra });
const time = async (issueId: string) => (await req('GET', `/issues/${issueId}/time`)).body.data;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.MCP_LOOPBACK_URL = `${base}/api`;
  const ana = await User.create({ email: 'ana@example.com', name: 'Ana', mustChangePassword: false });
  const org = await Organization.create({ name: 'Studio', slug: 'studio', createdBy: ana._id });
  await OrganizationMember.create({ organization: org._id, user: ana._id, role: 'org_member', status: 'active' });
  const p = await Project.create({ name: 'App', key: 'APP', lead: ana._id, taskflowOrganizationId: org._id });
  await createDefaultDesignations(String(p._id));
  await ensureUserIsDefaultProjectMember(String(p._id), String(ana._id));
  // Ana leads the project (members can't change or delete work logs).
  await ProjectMember.updateOne({ project: p._id, user: ana._id }, { $set: { permissions: [...ALL_PROJECT_PERMISSIONS] } });
  projectId = String(p._id);
  token = (await createToken(String(ana._id), String(org._id), { name: 'a' })).token;
});

afterAll(async () => {
  await flushAuditLogs();
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('remaining estimate (AUT-127)', () => {
  it('follows the original minus logged until someone sets it, then logging takes time off it', async () => {
    const a = await issue('Login', { timeEstimateMinutes: 600 });
    expect(await time(a)).toMatchObject({ originalMinutes: 600, loggedMinutes: 0, remainingMinutes: 600, remainingSet: false, overEstimate: false, rollup: null });

    expect((await log(a, 120)).status).toBe(201);
    expect(await time(a)).toMatchObject({ loggedMinutes: 120, remainingMinutes: 480, remainingSet: false });

    // Set it while logging: the original stays as the baseline.
    expect((await log(a, 60, { remaining: { mode: 'set', minutes: 600 } })).status).toBe(201);
    expect(await time(a)).toMatchObject({ originalMinutes: 600, loggedMinutes: 180, remainingMinutes: 600, remainingSet: true, overEstimate: true, overByMinutes: 180 });

    // Auto: a set remaining goes down by the time logged.
    await log(a, 90);
    expect(await time(a)).toMatchObject({ loggedMinutes: 270, remainingMinutes: 510 });

    // Leave: logging does not change it.
    await log(a, 30, { remaining: { mode: 'leave' } });
    expect(await time(a)).toMatchObject({ loggedMinutes: 300, remainingMinutes: 510 });

    // Changing and deleting a log adjust it by the difference.
    const logs = (await req('GET', `/issues/${a}/work-logs?limit=50`)).body.data.data as Array<{ _id: string; minutesSpent: number }>;
    const ninety = logs.find((l) => l.minutesSpent === 90)!;
    expect((await req('PATCH', `/issues/${a}/work-logs/${ninety._id}`, { minutesSpent: 120 })).status).toBe(200);
    expect(await time(a)).toMatchObject({ loggedMinutes: 330, remainingMinutes: 480 });
    expect((await req('DELETE', `/issues/${a}/work-logs/${ninety._id}`)).status).toBe(200);
    expect(await time(a)).toMatchObject({ loggedMinutes: 210, remainingMinutes: 600 });

    // Set it directly on the issue, and clear it to follow the original again.
    expect((await req('PATCH', `/issues/${a}`, { remainingEstimateMinutes: 45 })).status).toBe(200);
    expect(await time(a)).toMatchObject({ remainingMinutes: 45, overEstimate: false });
    expect((await req('PATCH', `/issues/${a}`, { remainingEstimateMinutes: null })).status).toBe(200);
    expect(await time(a)).toMatchObject({ remainingMinutes: 390, remainingSet: false });

    // "Leave" on an issue whose remaining follows the original pins it where it was.
    await log(a, 60, { remaining: { mode: 'leave' } });
    expect(await time(a)).toMatchObject({ remainingMinutes: 390, remainingSet: true });

    expect((await log(a, 10, { remaining: { mode: 'set' } })).status).toBe(400);
  });

  it('rolls up over sub-tasks and an epic without counting a parent estimate twice', async () => {
    const epic = await issue('Checkout epic', { type: 'Epic', timeEstimateMinutes: 10_000 });
    const story = await issue('Pay by card', { type: 'Story', parent: epic, timeEstimateMinutes: 5_000 });
    const t1 = await issue('Card form', { parent: story, timeEstimateMinutes: 240 });
    const t2 = await issue('3-D Secure', { parent: story, timeEstimateMinutes: 120 });
    await issue('Receipt email', { parent: epic });
    await log(t1, 60);
    await log(t2, 180);
    await log(story, 30);

    const s = await time(story);
    expect(s.rollup).toMatchObject({ originalMinutes: 360, loggedMinutes: 270, remainingMinutes: 180, issueCount: 3, unestimated: 0, overEstimate: true, overByMinutes: 90 });
    const e = await time(epic);
    expect(e.rollup).toMatchObject({ originalMinutes: 360, loggedMinutes: 270, remainingMinutes: 180, issueCount: 5, unestimated: 1 });
    expect(e.originalMinutes).toBe(10_000);
  });

  it('gives the sprint report remaining hours and an hours burndown', async () => {
    const sprint = (await req('POST', '/sprints', { name: 'Sprint 1', project: projectId })).body.data;
    const start = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
    const end = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
    await Sprint.updateOne({ _id: sprint._id }, { $set: { status: 'active', startDate: new Date(start), endDate: new Date(end) } });
    const x = await issue('Sprint work', { timeEstimateMinutes: 600, sprint: sprint._id });
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    await log(x, 120, {}, yesterday);
    await log(x, 60);

    const report = (await req('GET', `/projects/${projectId}/sprints/${sprint._id}/report`)).body.data;
    expect(report.hours).toMatchObject({ originalHours: 10, loggedHours: 3, remainingHours: 7, unestimated: 0 });
    const points = report.hours.points as Array<{ date: string; ideal: number; actual: number | null }>;
    expect(points[0]).toMatchObject({ date: start, ideal: 10, actual: 10 });
    expect(points.find((p) => p.date === yesterday)?.actual).toBe(8);
    expect(points.find((p) => p.date === today())?.actual).toBe(7);
    expect(points[points.length - 1]).toMatchObject({ date: end, ideal: 0, actual: null });
  });

  it('shows the time in get_issue and lets log_work set or keep the remaining time over MCP', async () => {
    const id = await issue('MCP work', { timeEstimateMinutes: 300 });
    expect((await mcp('log_work', { issue: id, minutes: 60, remainingMinutes: 500 })).isError).toBe(false);
    expect((await mcp('log_work', { issue: id, minutes: 60, keepRemaining: true })).isError).toBe(false);
    const got = await mcp('get_issue', { issue: id, includeComments: false });
    expect(got.data.time).toMatchObject({ originalMinutes: 300, loggedMinutes: 120, remainingMinutes: 500, overEstimate: true });
    expect((await mcp('update_issue', { issue: id, remainingEstimateMinutes: 30 })).isError).toBe(false);
    expect((await Issue.findById(id).lean())?.remainingEstimateMinutes).toBe(30);
  });
});
