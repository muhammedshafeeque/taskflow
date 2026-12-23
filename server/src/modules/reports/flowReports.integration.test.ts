import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { projectsRoutes } from '../projects/projects.routes';
import { errorHandler } from '../../middleware/errorHandler';
import { Role } from '../roles/role.model';
import { User } from '../auth/user.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { createToken } from '../apiTokens/apiToken.service';
import { Project } from '../projects/project.model';
import { Issue } from '../issues/issue.model';
import { IssueHistory } from '../issues/issueHistory.model';
import { Board } from '../boards/board.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { percentile } from './flowReports.service';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';

jest.mock('../../services/email.service', () => new Proxy({}, { get: (_t, name) => (name === '__esModule' ? true : name === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
const ids: Record<string, string> = {};
const tokens: Record<string, string> = {};

async function call(who: string, path: string) {
  const res = await fetch(`${base}/api${path}`, { headers: { Authorization: `Bearer ${tokens[who]}` } });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}

const DAY = 86_400_000;
const at = (s: string) => new Date(`${s}T12:00:00.000Z`);

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/api/projects', projectsRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const role = await Role.create({ name: 'Creator', permissions: [TASK_FLOW_PERMISSIONS.PROJECT.PROJECT.CREATE] });
  const owner = await User.create({ email: 'owner@example.com', name: 'owner', password: 'Passw0rd!x', mustChangePassword: false });
  const org = await Organization.create({ name: 'Co', slug: 'co', createdBy: owner._id });
  for (const name of ['lead', 'outsider']) {
    const u = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false, roleId: role._id });
    ids[name] = String(u._id);
    await OrganizationMember.create({ organization: org._id, user: u._id, role: 'org_member', status: 'active' });
    tokens[name] = (await createToken(ids[name], String(org._id), { name: 't' })).token;
  }
  const res = await fetch(`${base}/api/projects`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.lead}` },
    body: JSON.stringify({ name: 'Support', key: 'SUP', lead: ids.lead }),
  });
  ids.project = String(((await res.json()) as { data: { _id: string } }).data._id);
  await Project.updateOne(
    { _id: ids.project },
    {
      $set: {
        statuses: [
          { id: 'todo', name: 'To Do', order: 0, isClosed: false },
          { id: 'doing', name: 'Doing', order: 1, isClosed: false },
          { id: 'review', name: 'Review', order: 2, isClosed: false },
          { id: 'done', name: 'Done', order: 3, isClosed: true },
        ],
      },
    }
  );

  const mk = async (key: string, status: string, created: string, extra: Record<string, unknown> = {}) => {
    const i = await Issue.create({ project: ids.project, key, title: key, type: 'Task', status, priority: 'Medium', reporter: ids.lead, ...extra });
    await Issue.collection.updateOne({ _id: i._id }, { $set: { createdAt: at(created) } });
    return i._id;
  };
  const move = (issue: unknown, from: string, to: string, when: string) =>
    IssueHistory.create({ issue, author: ids.lead, action: 'field_change', field: 'status', fromValue: from, toValue: to, activityAt: at(when) });

  // A: To Do 1 Dec → Doing 3 Dec → Done 5 Dec (lead 4 d, cycle 2 d).
  const a = await mk('SUP-1', 'Done', '2026-12-01', { labels: ['web'] });
  await move(a, 'To Do', 'Doing', '2026-12-03');
  await move(a, 'Doing', 'Done', '2026-12-05');
  // B: To Do 2 Dec → Doing 4 Dec → Review 8 Dec → Done 10 Dec (lead 8 d, cycle 6 d), a bug.
  const b = await mk('SUP-2', 'Done', '2026-12-02', { type: 'Bug' });
  await move(b, 'To Do', 'Doing', '2026-12-04');
  await move(b, 'Doing', 'Review', '2026-12-08');
  await move(b, 'Review', 'Done', '2026-12-10');
  // C: still in Review since 6 Dec, started 5 Dec.
  const c = await mk('SUP-3', 'Review', '2026-12-04', { assignee: ids.lead });
  await move(c, 'To Do', 'Doing', '2026-12-05');
  await move(c, 'Doing', 'Review', '2026-12-06');
  // D: never started, still To Do.
  await mk('SUP-4', 'To Do', '2026-12-06');
  // E: done straight from To Do (no cycle time), outside a date range that ends 9 Dec.
  const e = await mk('SUP-5', 'Done', '2026-12-07');
  await move(e, 'To Do', 'Done', '2026-12-09');

  const board = await Board.create({
    name: 'Kanban',
    type: 'Kanban',
    project: ids.project,
    columns: [
      { name: 'Doing', statusId: 'doing', order: 0 },
      { name: 'Done', statusId: 'done', order: 1 },
    ],
  });
  ids.board = String(board._id);
});

afterAll(async () => {
  await flushAuditLogs();
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('flow reports (AUT-128)', () => {
  it('builds cumulative flow, lead and cycle time, throughput and ageing WIP from status history', async () => {
    const res = await call('lead', `/projects/${ids.project}/flow-report?from=2026-12-01&to=2026-12-14`);
    expect(res.status).toBe(200);
    const r = res.body.data;
    expect(r.statuses.map((s: { name: string; started: boolean }) => [s.name, s.started])).toEqual([
      ['To Do', false],
      ['Doing', true],
      ['Review', true],
      ['Done', false],
    ]);
    expect(r.cumulativeFlow).toHaveLength(14);
    const day = (d: string) => r.cumulativeFlow.find((x: { date: string }) => x.date === d).counts;
    expect(day('2026-12-01')).toEqual({ 'To Do': 1, Doing: 0, Review: 0, Done: 0 });
    expect(day('2026-12-05')).toEqual({ 'To Do': 0, Doing: 2, Review: 0, Done: 1 });
    expect(day('2026-12-14')).toEqual({ 'To Do': 1, Doing: 0, Review: 1, Done: 3 });

    const byKey = Object.fromEntries(r.finished.map((f: { key: string }) => [f.key, f]));
    expect(byKey['SUP-1']).toMatchObject({ doneAt: '2026-12-05', leadDays: 4, cycleDays: 2 });
    expect(byKey['SUP-2']).toMatchObject({ doneAt: '2026-12-10', leadDays: 8, cycleDays: 6 });
    expect(byKey['SUP-5']).toMatchObject({ leadDays: 2, cycleDays: null });
    expect(r.cycleTime).toMatchObject({ count: 2, p50: 2, p85: 6 });
    expect(r.leadTime).toMatchObject({ count: 3, p50: 4, p85: 8 });

    expect(r.throughput).toEqual([
      { weekStart: '2026-11-30', done: 1 },
      { weekStart: '2026-12-07', done: 2 },
      { weekStart: '2026-12-14', done: 0 },
    ]);

    expect(r.ageingWip).toHaveLength(1);
    expect(r.ageingWip[0]).toMatchObject({ key: 'SUP-3', status: 'Review', assignee: 'lead', beyondP85: true });
    expect(r.ageingWip[0].daysInStatus).toBeGreaterThan(r.ageingWip[0].daysSinceStart - 1.01);
  });

  it('filters by type, label, assignee and board, and limits the range', async () => {
    const bugs = (await call('lead', `/projects/${ids.project}/flow-report?from=2026-12-01&to=2026-12-14&type=Bug`)).body.data;
    expect(bugs.finished.map((f: { key: string }) => f.key)).toEqual(['SUP-2']);
    const web = (await call('lead', `/projects/${ids.project}/flow-report?from=2026-12-01&to=2026-12-14&label=web`)).body.data;
    expect(web.finished.map((f: { key: string }) => f.key)).toEqual(['SUP-1']);
    const mine = (await call('lead', `/projects/${ids.project}/flow-report?from=2026-12-01&to=2026-12-14&assignee=${ids.lead}`)).body.data;
    expect(mine.ageingWip.map((w: { key: string }) => w.key)).toEqual(['SUP-3']);
    expect(mine.finished).toHaveLength(0);
    const unassigned = (await call('lead', `/projects/${ids.project}/flow-report?from=2026-12-01&to=2026-12-14&assignee=unassigned`)).body.data;
    expect(unassigned.finished).toHaveLength(3);

    const board = (await call('lead', `/projects/${ids.project}/flow-report?from=2026-12-01&to=2026-12-14&board=${ids.board}`)).body.data;
    expect(board.board).toMatchObject({ name: 'Kanban' });
    expect(board.statuses.map((s: { name: string }) => s.name)).toEqual(['Doing', 'Done']);
    expect(Object.keys(board.cumulativeFlow[0].counts)).toEqual(['Doing', 'Done']);

    const short = (await call('lead', `/projects/${ids.project}/flow-report?from=2026-12-01&to=2026-12-09`)).body.data;
    expect(short.finished.map((f: { key: string }) => f.key)).toEqual(['SUP-1', 'SUP-5']);
    expect((await call('lead', `/projects/${ids.project}/flow-report?from=2026-12-09&to=2026-12-01`)).status).toBe(400);
    expect((await call('lead', `/projects/${ids.project}/flow-report?from=2025-01-01&to=2026-12-01`)).status).toBe(400);
  });

  it('follows project read permission', async () => {
    expect((await call('outsider', `/projects/${ids.project}/flow-report`)).status).toBe(403);
  });

  it('works out nearest-rank percentiles', () => {
    expect(percentile([], 50)).toBeNull();
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 85)).toBe(9);
    expect(percentile([3], 95)).toBe(3);
    void DAY;
  });
});
