/**
 * AUT-188: the org chart from Carl down with open positions, a move on the chart that proposes a job change, the
 * headcount plan against people and open hiring, and 12 months of people analytics from snapshots, with pay and
 * diversity only for people allowed to see them.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { User } from '../auth/user.model';
import { Role } from '../roles/role.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { createToken } from '../apiTokens/apiToken.service';
import { errorHandler } from '../../middleware/errorHandler';
import { hrmsRoutes } from './hrms.routes';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsHiringRequest } from './models/hrmsHiringRequest.model';
import { HrmsResignation } from './models/hrmsResignation.model';
import { HrmsJobChange } from './models/hrmsJobChange.model';
import { HrmsPeopleSnapshot } from './models/hrmsOrgPlanning.model';
import { suppressSmall } from './groupSize';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let org: mongoose.Types.ObjectId;
const emp: Record<string, string> = {};
const token: Record<string, string> = {};
const call = async (who: string, method: string, path: string, body?: unknown) => {
  const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token[who]}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json()) as { message?: string; data?: any } };
};
const now = new Date();
const monthsAgo = (n: number, day = 15) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - n, day));
const key = (d: Date) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/hrms', hrmsRoutes);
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
  await mongoose.connection.dropDatabase();
  org = (await Organization.create({ name: 'Office', slug: 'office', createdBy: new mongoose.Types.ObjectId() }))._id as mongoose.Types.ObjectId;
  const hr = await Role.create({ name: 'HR', permissions: ['taskflow.hr.employee.list', 'taskflow.hr.employee.read', 'taskflow.hr.employee.update', 'taskflow.hr.dashboard.read', 'taskflow.hr.scope.all', 'taskflow.hr.salary.read', 'taskflow.hr.policy.manage', 'taskflow.hr.hiring_request.approve', 'taskflow.hr.job_change.request'] });
  const lead = await Role.create({ name: 'Lead', permissions: ['taskflow.hr.employee.list', 'taskflow.hr.dashboard.read', 'taskflow.hr.scope.team'] });
  // Carl runs the company, Dev leads Development with Jo and Kim, Pam is in Sales. Sam resigned, Lee was let go.
  const people: Array<[string, Record<string, unknown>]> = [
    ['carl', { department: 'Management', designation: 'CEO', joinedDate: monthsAgo(80) }],
    ['dev', { department: 'Development', designation: 'Engineering lead', joinedDate: monthsAgo(40), manager: 'carl' }],
    ['jo', { department: 'Development', designation: 'Engineer', joinedDate: monthsAgo(20), manager: 'dev' }],
    ['kim', { department: 'Development', designation: 'Engineer', joinedDate: monthsAgo(3), manager: 'dev' }],
    ['pam', { department: 'Sales', designation: 'Account executive', joinedDate: monthsAgo(14), manager: 'carl' }],
    ['sam', { department: 'Development', joinedDate: monthsAgo(30), manager: 'dev', exitDate: monthsAgo(2), status: 'terminated' }],
    ['lee', { department: 'Sales', joinedDate: monthsAgo(10), manager: 'pam', exitDate: monthsAgo(5), status: 'terminated' }],
    ['hana', { department: 'People', designation: 'HR manager', joinedDate: monthsAgo(24), manager: 'carl' }],
  ];
  for (const [name, p] of people) {
    const { manager, ...rest } = p as { manager?: string };
    const user = await User.create({ email: `${name}@office.test`, name, password: 'Passw0rd!x', mustChangePassword: false, ...(name === 'hana' ? { roleId: hr._id } : name === 'dev' ? { roleId: lead._id } : {}) });
    await OrganizationMember.create({ organization: org, user: user._id, role: 'org_member', status: 'active' });
    token[name] = (await createToken(String(user._id), String(org), { name: 't' })).token;
    emp[name] = String((await HrmsEmployee.create({ taskflowOrganizationId: org, userId: user._id, employeeCode: name, name, annualCtc: 120000, currency: 'USD', status: 'active', ...rest, ...(manager ? { managerId: emp[manager] } : {}) }))._id);
  }
  await HrmsResignation.create({ taskflowOrganizationId: org, employeeId: emp.sam, status: 'accepted', reason: 'Better pay', submittedAt: monthsAgo(3), requestedLastDay: monthsAgo(2), noticePeriodDays: 30, noticeLastDay: monthsAgo(2), hr: { lastWorkingDay: monthsAgo(2), at: monthsAgo(3) } });
  await HrmsHiringRequest.create({ taskflowOrganizationId: org, title: 'Engineer', department: 'Development', headcount: 2, status: 'approved', requestedBy: new mongoose.Types.ObjectId() });
});

describe('org chart (AUT-188)', () => {
  it('shows everyone from Carl down, with open positions under the department head', async () => {
    const { nodes, roots } = (await call('hana', 'GET', '/hrms/org-chart')).body.data;
    const by = Object.fromEntries(nodes.map((n: { id: string }) => [n.id, n]));
    expect(roots).toEqual([emp.carl]);
    expect(by[emp.jo]).toMatchObject({ managerId: emp.dev, designation: 'Engineer', department: 'Development' });
    expect(by[emp.sam]).toBeUndefined();
    const open = nodes.filter((n: { open?: boolean }) => n.open);
    expect(open).toHaveLength(2);
    expect(open.every((n: { managerId: string }) => n.managerId === emp.dev)).toBe(true);

    // Dev reaches only his own team, so the chart starts at him.
    const mine = (await call('dev', 'GET', '/hrms/org-chart')).body.data;
    expect(mine.nodes.filter((n: { open?: boolean }) => !n.open).map((n: { name: string }) => n.name).sort()).toEqual(['dev', 'jo', 'kim']);
    expect(mine.roots).toContain(emp.dev);
  });

  it('proposes a job change when someone is moved to a new manager', async () => {
    const moved = await call('hana', 'POST', '/hrms/org-chart/move', { employeeId: emp.kim, managerId: emp.jo });
    expect(moved.status).toBe(201);
    const change = await HrmsJobChange.findOne({ employeeId: emp.kim }).lean();
    expect(change?.kind).toBe('transfer');
    expect(String((change?.to as { managerId?: unknown } | undefined)?.managerId)).toBe(emp.jo);
    expect((await call('dev', 'POST', '/hrms/org-chart/move', { employeeId: emp.kim, managerId: emp.jo })).status).toBe(403);
  });
});

describe('headcount plan (AUT-188)', () => {
  it('counts people in post and open hiring against approved positions', async () => {
    const q = `${now.getUTCFullYear()}-Q${Math.floor(now.getUTCMonth() / 3) + 1}`;
    expect((await call('hana', 'PUT', '/hrms/headcount-plan', { department: 'Development', quarter: q, approvedPositions: 6, budget: 900000 })).status).toBe(200);
    expect((await call('hana', 'PUT', '/hrms/headcount-plan', { department: 'Development', quarter: 'next year', approvedPositions: 6 })).status).toBe(400);
    const rows = (await call('hana', 'GET', `/hrms/headcount-plan?quarter=${q}`)).body.data.rows;
    expect(rows.find((r: { department: string }) => r.department === 'Development')).toMatchObject({ approved: 6, filled: 3, open: 2, available: 1, overPlan: 0, budget: 900000, annualCost: 360000 });
    expect(rows.find((r: { department: string }) => r.department === 'Sales')).toMatchObject({ approved: 0, filled: 1, overPlan: 1, planned: false });
    // No pay rights, no budget or cost.
    const lead = (await call('dev', 'GET', `/hrms/headcount-plan?quarter=${q}`)).body.data.rows[0];
    expect(lead.budget).toBeUndefined();
    expect(lead.annualCost).toBeUndefined();
  });
});

describe('people analytics (AUT-188)', () => {
  it('fills 12 months from snapshots, with leavers by kind and reason', async () => {
    const data = (await call('hana', 'GET', '/hrms/analytics?months=12')).body.data;
    expect(data.series).toHaveLength(12);
    const at = (d: Date) => data.series.find((s: { month: string }) => s.month === key(d));
    expect(at(monthsAgo(2))).toMatchObject({ leavers: 1, voluntaryLeavers: 1, involuntaryLeavers: 0, leaverReasons: [{ reason: 'Better pay', count: 1 }] });
    expect(at(monthsAgo(5))).toMatchObject({ leavers: 1, voluntaryLeavers: 0, involuntaryLeavers: 1 });
    expect(at(monthsAgo(3))).toMatchObject({ joiners: 1 });
    expect(at(monthsAgo(0))).toMatchObject({ headcount: 6, spanOfControl: { managers: 2, max: 3 } });
    expect(at(monthsAgo(0)).byDepartment.find((d: { department: string }) => d.department === 'Development')).toMatchObject({ headcount: 3, monthlyCost: 30000 });
    // Past months are kept; the current one isn't.
    expect(await HrmsPeopleSnapshot.countDocuments({ taskflowOrganizationId: org })).toBe(11);
  });

  it('shows diversity only as totals of groups at the minimum size, and only to people who reach everyone', async () => {
    const set = (name: string, gender: string) => call('hana', 'PUT', `/hrms/employees/${emp[name]}/diversity`, { gender });
    for (const name of ['carl', 'dev', 'jo', 'kim', 'pam']) await set(name, 'Woman');
    await set('hana', 'Man');
    expect(JSON.stringify((await call('hana', 'GET', `/hrms/employees`)).body.data)).not.toContain('Woman');
    const current = (await call('hana', 'GET', '/hrms/analytics?months=1')).body.data.series[0];
    expect(current.diversity).toEqual({ gender: { Woman: 5 } });
    const lead = (await call('dev', 'GET', '/hrms/analytics?months=1')).body.data.series[0];
    expect(lead.diversity).toBeUndefined();
    expect(lead.byDepartment[0].monthlyCost).toBeUndefined();
    expect((await call('hana', 'PUT', '/hrms/privacy-settings', { minGroupSize: 2 })).status).toBe(400);
  });

  it('folds small groups together and hides the rest when it is still small', () => {
    expect(suppressSmall({ a: 7, b: 2, c: 1 }, 5)).toEqual({ a: 7 });
    expect(suppressSmall({ a: 7, b: 3, c: 3 }, 5)).toEqual({ a: 7, 'Other (groups under 5)': 6 });
  });
});
