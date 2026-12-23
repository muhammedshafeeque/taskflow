import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { projectsRoutes } from './projects.routes';
import { errorHandler } from '../../middleware/errorHandler';
import { Role } from '../roles/role.model';
import { User } from '../auth/user.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { createToken } from '../apiTokens/apiToken.service';
import { Issue } from '../issues/issue.model';
import { WorkLog } from '../workLogs/workLog.model';
import { HrmsEmployee } from '../hrms/models/hrmsEmployee.model';
import { AuditLog } from '../auditLogs/auditLog.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { ProjectMember } from './projectMember.model';
import { getOverview } from '../dashboard/overview.service';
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
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { success?: boolean; message?: string; data?: any } };
}

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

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
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  const pmRole = await Role.create({
    name: 'PM',
    permissions: [TASK_FLOW_PERMISSIONS.PROJECT.PROJECT.CREATE, TASK_FLOW_PERMISSIONS.PROJECT.PROJECT.UPDATE, TASK_FLOW_PERMISSIONS.TASKFLOW.PLATFORM.PROFITABILITY.READ],
  });
  const plainRole = await Role.create({ name: 'Plain', permissions: [] });
  const owner = await User.create({ email: 'owner@example.com', name: 'owner', password: 'Passw0rd!x', mustChangePassword: false });
  const org = await Organization.create({ name: 'Co', slug: 'co', createdBy: owner._id });
  orgId = String(org._id);
  for (const [name, role] of [['lead', pmRole], ['member', plainRole]] as const) {
    const u = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false, roleId: role._id });
    ids[name] = String(u._id);
    await OrganizationMember.create({ organization: org._id, user: u._id, role: 'org_member', status: 'active' });
    tokens[name] = (await createToken(ids[name], orgId, { name: 't' })).token;
  }
});

async function makeProject(key: string) {
  const res = await call('lead', 'POST', '/projects', { name: `Project ${key}`, key, lead: ids.lead });
  expect(res.status).toBe(201);
  return String(res.body.data._id);
}

/** Adds `member` to the project with the same project permissions as the lead. */
async function addMember(projectId: string) {
  const lead = await ProjectMember.findOne({ project: projectId, user: ids.lead }).lean();
  await ProjectMember.create({ project: projectId, user: ids.member, role: lead!.role, designationId: lead!.designationId, permissions: lead!.permissions });
}

describe('project schedule and budget (AUT-126)', () => {
  it('sets the plan, needs a reason to change dates or budget once set, and keeps the history', async () => {
    const pid = await makeProject('PLAN');
    const empty = await call('lead', 'GET', `/projects/${pid}/plan`);
    expect(empty.status).toBe(200);
    expect(empty.body.data).toMatchObject({ startDate: null, targetEndDate: null, phase: null, budgetHours: null, planHealth: null, history: [] });
    expect(empty.body.data.phases).toEqual(['Initiation', 'Planning', 'Execution', 'Monitoring', 'Closing']);

    // First time: no reason needed.
    const set = await call('lead', 'PATCH', `/projects/${pid}/plan`, {
      startDate: day(-10),
      targetEndDate: day(30),
      phase: 'execution',
      budgetHours: 10,
      budgetAmount: 1000,
      budgetCurrency: 'usd',
    });
    expect(set.status).toBe(200);
    expect(set.body.data.plan).toMatchObject({ startDate: day(-10), targetEndDate: day(30), phase: 'Execution', budgetHours: 10, budgetAmount: 1000, budgetCurrency: 'USD' });

    // Changing a budget that is set needs a reason.
    const noReason = await call('lead', 'PATCH', `/projects/${pid}/plan`, { budgetHours: 20 });
    expect(noReason.status).toBe(400);
    expect(noReason.body.message).toMatch(/reason/i);
    // A phase change alone does not.
    expect((await call('lead', 'PATCH', `/projects/${pid}/plan`, { phase: 'Monitoring' })).status).toBe(200);
    const withReason = await call('lead', 'PATCH', `/projects/${pid}/plan`, { budgetHours: 20, targetEndDate: day(45), reason: 'Client added the reporting module' });
    expect(withReason.status).toBe(200);
    const history = withReason.body.data.plan.history;
    expect(history).toHaveLength(3);
    expect(history[0]).toMatchObject({ reason: 'Client added the reporting module', by: { id: ids.lead, name: 'lead' } });
    expect(history[0].changes).toEqual(
      expect.arrayContaining([
        { field: 'budgetHours', from: 10, to: 20 },
        { field: 'targetEndDate', from: day(30), to: day(45) },
      ])
    );
    expect(history[2].changes).toEqual(expect.arrayContaining([{ field: 'phase', from: null, to: 'Execution' }]));

    // Saving the same values changes nothing and adds no history.
    const same = await call('lead', 'PATCH', `/projects/${pid}/plan`, { budgetHours: 20 });
    expect(same.body.data.changed).toBe(false);
    expect(same.body.data.plan.history).toHaveLength(3);

    await flushAuditLogs();
    const audit = await AuditLog.find({ action: 'project.plan_changed', resourceId: pid }).lean();
    expect(audit).toHaveLength(3);

    // The project payload carries the plan fields but not the history.
    const project = await call('lead', 'GET', `/projects/${pid}`);
    expect(project.body.data).toMatchObject({ phase: 'Monitoring', budgetHours: 20 });
    expect(project.body.data.planChanges).toBeUndefined();
  });

  it('rejects an unknown phase, an end before the start, and a money budget without a currency', async () => {
    const pid = await makeProject('BAD');
    expect((await call('lead', 'PATCH', `/projects/${pid}/plan`, { phase: 'Dreaming' })).status).toBe(400);
    expect((await call('lead', 'PATCH', `/projects/${pid}/plan`, { startDate: day(5), targetEndDate: day(1) })).status).toBe(400);
    expect((await call('lead', 'PATCH', `/projects/${pid}/plan`, { budgetAmount: 500 })).status).toBe(400);
    expect((await call('lead', 'PATCH', `/projects/${pid}/plan`, { startDate: '12/01/2026' })).status).toBe(400);
  });

  it('works out logged hours, cost, burn, remaining work, late and over budget, and shows cost only to people who may see it', async () => {
    const pid = await makeProject('ACT');
    await addMember(pid);
    await HrmsEmployee.create({ taskflowOrganizationId: orgId, userId: ids.lead, employeeCode: 'E1', name: 'lead', joinedDate: new Date('2024-01-01'), hourlyCostRate: 50 });
    const a = await Issue.create({ project: pid, key: 'ACT-1', title: 'A', type: 'Task', status: 'Todo', priority: 'Medium', reporter: ids.lead, timeEstimateMinutes: 600 });
    const b = await Issue.create({ project: pid, key: 'ACT-2', title: 'B', type: 'Task', status: 'Done', priority: 'Medium', reporter: ids.lead, timeEstimateMinutes: 120 });
    const parent = await Issue.create({ project: pid, key: 'ACT-3', title: 'Parent', type: 'Story', status: 'Todo', priority: 'Medium', reporter: ids.lead, timeEstimateMinutes: 6000 });
    await Issue.create({ project: pid, key: 'ACT-4', title: 'Child', type: 'Task', status: 'Todo', priority: 'Medium', reporter: ids.lead, parent: parent._id });
    // 2 h by the lead (rated at 50/h) on A, 2 h by the member (no rate) on B, both in the last week.
    await WorkLog.create({ issue: a._id, author: ids.lead, minutesSpent: 120, date: new Date(Date.now() - 2 * 86_400_000) });
    await WorkLog.create({ issue: b._id, author: ids.member, minutesSpent: 120, date: new Date(Date.now() - 3 * 86_400_000) });

    await call('lead', 'PATCH', `/projects/${pid}/plan`, { targetEndDate: day(-3), budgetHours: 3, budgetAmount: 1000, budgetCurrency: 'EUR' });
    const plan = (await call('lead', 'GET', `/projects/${pid}/plan`)).body.data;
    expect(plan.loggedHours).toBe(4);
    expect(plan.hoursBurnPct).toBe(133.3);
    expect(plan.cost).toBe(100);
    expect(plan.moneyBurnPct).toBe(10);
    expect(plan.unratedHours).toBe(2);
    // Open leaves: A has 8 h left (10 h estimate − 2 h logged); the parent is left out, the child has no estimate.
    expect(plan.remainingHours).toBe(8);
    expect(plan.unestimatedOpen).toBe(1);
    expect(plan.openIssues).toBe(3);
    expect(plan.daysLate).toBe(3);
    expect(plan).toMatchObject({ late: true, overBudget: true, planHealth: 'off_track', costVisible: true });
    expect(plan.forecastFinish).not.toBeNull();

    const asMember = (await call('member', 'GET', `/projects/${pid}/plan`)).body.data;
    expect(asMember.costVisible).toBe(false);
    expect(asMember.cost).toBeUndefined();
    expect(asMember.moneyBurnPct).toBeUndefined();
    expect(asMember.loggedHours).toBe(4);

    // The PM overview counts the plan in project health.
    const overview = await getOverview(ids.lead, orgId, { projectId: pid });
    expect(overview.projects[0].health).toBe('off_track');
    expect(overview.projects[0].plan).toMatchObject({ late: true, overBudget: true, budgetHours: 3, hasMoneyBudget: true, planHealth: 'off_track' });
  });

  it('marks a project at risk when the forecast finish is after the target end', async () => {
    const pid = await makeProject('SLIP');
    const a = await Issue.create({ project: pid, key: 'SLIP-1', title: 'A', type: 'Task', status: 'Todo', priority: 'Medium', reporter: ids.lead, timeEstimateMinutes: 100 * 60 });
    // About 1 h a day over the last 4 weeks, with 99 h left: far past a target 10 days out.
    await WorkLog.create({ issue: a._id, author: ids.lead, minutesSpent: 60, date: new Date(Date.now() - 86_400_000) });
    await call('lead', 'PATCH', `/projects/${pid}/plan`, { targetEndDate: day(10) });
    const plan = (await call('lead', 'GET', `/projects/${pid}/plan`)).body.data;
    expect(plan.late).toBe(false);
    expect(plan.forecastSlipDays).toBeGreaterThan(0);
    expect(plan.planHealth).toBe('at_risk');
  });

  it('lets people with project update permission change the workspace phase list', async () => {
    expect((await call('member', 'PUT', '/projects/phases', { phases: ['Discovery'] })).status).toBe(403);
    const res = await call('lead', 'PUT', '/projects/phases', { phases: [' Discovery ', 'Build', 'build', 'Run'] });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual(['Discovery', 'Build', 'Run']);
    expect((await call('member', 'GET', '/projects/phases')).body.data).toEqual(['Discovery', 'Build', 'Run']);
    expect((await call('lead', 'PUT', '/projects/phases', { phases: [] })).status).toBe(400);
    const pid = await makeProject('PH');
    expect((await call('lead', 'PATCH', `/projects/${pid}/plan`, { phase: 'Execution' })).status).toBe(400);
    expect((await call('lead', 'PATCH', `/projects/${pid}/plan`, { phase: 'Build' })).status).toBe(200);
  });

  it('needs project settings permission to change the plan', async () => {
    const pid = await makeProject('PERM');
    expect((await call('member', 'PATCH', `/projects/${pid}/plan`, { budgetHours: 5 })).status).toBe(403);
    expect((await call('member', 'GET', `/projects/${pid}/plan`)).status).toBe(403);
  });
});
