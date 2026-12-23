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
import { Issue } from '../issues/issue.model';
import { IssueLink } from '../issues/issueLink.model';
import { IssueHistory } from '../issues/issueHistory.model';
import { HrmsHoliday } from '../hrms/models/hrmsPolicy.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { addWorkingDays, earliestStart, workingLength } from './reschedule.service';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';

jest.mock('../../services/email.service', () => new Proxy({}, { get: (_t, name) => (name === '__esModule' ? true : name === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let orgId = '';
const ids: Record<string, string> = {};
const tokens: Record<string, string> = {};

async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens[who]}` },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}

const D = (s: string) => new Date(`${s}T00:00:00.000Z`);
const day = (s: string) => D(s).getTime();
const weekends = { isOff: (_e: string | null, d: number) => [0, 6].includes(new Date(d).getUTCDay()) };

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
  await mongoose.connection.dropDatabase();
  const role = await Role.create({ name: 'Creator', permissions: [TASK_FLOW_PERMISSIONS.PROJECT.PROJECT.CREATE] });
  const owner = await User.create({ email: 'owner@example.com', name: 'owner', password: 'Passw0rd!x', mustChangePassword: false });
  const org = await Organization.create({ name: 'Co', slug: 'co', createdBy: owner._id });
  orgId = String(org._id);
  for (const name of ['lead', 'outsider']) {
    const u = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false, roleId: role._id });
    ids[name] = String(u._id);
    await OrganizationMember.create({ organization: org._id, user: u._id, role: 'org_member', status: 'active' });
    tokens[name] = (await createToken(ids[name], orgId, { name: 't' })).token;
  }
  const res = await call('lead', 'POST', '/projects', { name: 'Build', key: 'BLD', lead: ids.lead });
  ids.project = String(res.body.data._id);
});

async function issue(key: string, start: string, due: string) {
  const i = await Issue.create({ project: ids.project, key, title: key, type: 'Task', status: 'Todo', priority: 'Medium', reporter: ids.lead, startDate: D(start), dueDate: D(due) });
  return String(i._id);
}
const blocks = (a: string, b: string, lagDays?: number) => IssueLink.create({ sourceIssue: a, targetIssue: b, linkType: 'blocks', createdBy: ids.lead, ...(lagDays ? { lagDays } : {}) });

describe('working-day arithmetic (AUT-130)', () => {
  it('skips weekends, keeps lengths in working days and applies lag and lead', () => {
    // Friday 2027-01-08 + 1 working day = Monday 11th.
    expect(new Date(addWorkingDays(weekends, null, day('2027-01-08'), 1)).toISOString().slice(0, 10)).toBe('2027-01-11');
    expect(new Date(addWorkingDays(weekends, null, day('2027-01-11'), -1)).toISOString().slice(0, 10)).toBe('2027-01-08');
    expect(workingLength(weekends, null, day('2027-01-07'), day('2027-01-12'))).toBe(4);
    // A ends Friday: B may start Monday, or Wednesday with 2 days of lag, or Thursday the 7th with 2 days of lead.
    const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
    expect(iso(earliestStart(weekends, null, day('2027-01-08'), 0))).toBe('2027-01-11');
    expect(iso(earliestStart(weekends, null, day('2027-01-08'), 2))).toBe('2027-01-13');
    expect(iso(earliestStart(weekends, null, day('2027-01-08'), -2))).toBe('2027-01-07');
  });
});

describe('dependency-aware rescheduling (AUT-130)', () => {
  it('previews and applies a cascade that keeps working-day lengths, and records history', async () => {
    // A Mon 4–Fri 8 Jan blocks B Mon 11–Tue 12, which blocks C Wed 13 (lag 1 day) –Thu 14.
    const a = await issue('BLD-1', '2027-01-04', '2027-01-08');
    const b = await issue('BLD-2', '2027-01-11', '2027-01-12');
    const c = await issue('BLD-3', '2027-01-14', '2027-01-15');
    await blocks(a, b);
    await blocks(b, c, 1);
    expect((await call('lead', 'GET', `/projects/${ids.project}/timeline`)).body.data.conflicts).toEqual([]);

    // Move A's end to Tuesday 12th.
    const preview = await call('lead', 'POST', `/projects/${ids.project}/timeline/reschedule-preview`, { issueId: a, dueDate: '2027-01-12' });
    expect(preview.status).toBe(200);
    expect(preview.body.data.shifts).toEqual([
      expect.objectContaining({ key: 'BLD-2', from: { startDate: '2027-01-11', dueDate: '2027-01-12' }, to: { startDate: '2027-01-13', dueDate: '2027-01-14' }, because: 'BLD-1' }),
      // C: B now ends Thu 14th, so with 1 day of lag C starts Mon 18th and keeps its 2 working days.
      expect.objectContaining({ key: 'BLD-3', to: { startDate: '2027-01-18', dueDate: '2027-01-19' }, because: 'BLD-2' }),
    ]);
    // Nothing is saved by a preview.
    expect((await Issue.findById(b).lean())?.startDate?.toISOString().slice(0, 10)).toBe('2027-01-11');

    const applied = await call('lead', 'POST', `/projects/${ids.project}/timeline/reschedule`, { issueId: a, dueDate: '2027-01-12', shiftDependents: true });
    expect(applied.status).toBe(200);
    expect(applied.body.data).toMatchObject({ shifted: 2, conflicts: [] });
    const [ra, rb, rc] = await Promise.all([a, b, c].map((x) => Issue.findById(x).lean()));
    expect(ra?.dueDate?.toISOString().slice(0, 10)).toBe('2027-01-12');
    expect([rb?.startDate, rb?.dueDate].map((d) => d?.toISOString().slice(0, 10))).toEqual(['2027-01-13', '2027-01-14']);
    expect([rc?.startDate, rc?.dueDate].map((d) => d?.toISOString().slice(0, 10))).toEqual(['2027-01-18', '2027-01-19']);
    const history = await IssueHistory.find({ issue: b, field: 'startDate' }).lean();
    expect(history[0]).toMatchObject({ fromValue: '2027-01-11', toValue: '2027-01-13' });
  });

  it('keeps dependents where they are when asked, and marks the conflict on the timeline', async () => {
    const a = await issue('BLD-1', '2027-01-04', '2027-01-08');
    const b = await issue('BLD-2', '2027-01-11', '2027-01-12');
    await blocks(a, b);
    const res = await call('lead', 'POST', `/projects/${ids.project}/timeline/reschedule`, { issueId: a, dueDate: '2027-01-11' });
    expect(res.body.data.shifted).toBe(0);
    expect(res.body.data.conflicts).toEqual([expect.objectContaining({ from: expect.objectContaining({ key: 'BLD-1', end: '2027-01-11' }), to: expect.objectContaining({ key: 'BLD-2', start: '2027-01-11' }), earliestStart: '2027-01-12', daysEarly: 1 })]);
    const tl = (await call('lead', 'GET', `/projects/${ids.project}/timeline`)).body.data;
    expect(tl.dependencies).toEqual([{ from: a, to: b, conflict: true }]);
    expect(tl.conflicts).toHaveLength(1);
  });

  it('skips company holidays and never moves a dependent earlier', async () => {
    await HrmsHoliday.create({ taskflowOrganizationId: orgId, date: D('2027-01-13'), name: 'Festival' });
    const a = await issue('BLD-1', '2027-01-04', '2027-01-08');
    const b = await issue('BLD-2', '2027-01-11', '2027-01-12');
    const far = await issue('BLD-3', '2027-02-01', '2027-02-02');
    await blocks(a, b);
    await blocks(a, far);
    const preview = (await call('lead', 'POST', `/projects/${ids.project}/timeline/reschedule-preview`, { issueId: a, dueDate: '2027-01-11' })).body.data;
    // Tue 12th is free, Wed 13th is a holiday, so B's 2 working days end on Thursday 14th.
    expect(preview.shifts).toEqual([expect.objectContaining({ key: 'BLD-2', to: { startDate: '2027-01-12', dueDate: '2027-01-14' } })]);
  });

  it('follows permissions and checks the issue belongs to the project', async () => {
    const a = await issue('BLD-1', '2027-01-04', '2027-01-08');
    expect((await call('outsider', 'POST', `/projects/${ids.project}/timeline/reschedule-preview`, { issueId: a, dueDate: '2027-01-12' })).status).toBe(403);
    expect((await call('lead', 'POST', `/projects/${ids.project}/timeline/reschedule-preview`, { issueId: new mongoose.Types.ObjectId().toString(), dueDate: '2027-01-12' })).status).toBe(404);
    expect((await call('lead', 'POST', `/projects/${ids.project}/timeline/reschedule`, { issueId: a, startDate: '2027-01-12', dueDate: '2027-01-10' })).status).toBe(400);
  });

  it('carries the lag on the timeline', async () => {
    const a = await issue('BLD-1', '2027-01-04', '2027-01-08');
    const b = await issue('BLD-2', '2027-01-14', '2027-01-15');
    await blocks(a, b, 3);
    const tl = (await call('lead', 'GET', `/projects/${ids.project}/timeline`)).body.data;
    expect(tl.dependencies).toEqual([{ from: a, to: b, lagDays: 3 }]);
  });
});
