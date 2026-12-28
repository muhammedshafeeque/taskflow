/** AUT-109: Jo's week is drafted from what Jo did; only what Jo accepts is logged, under the project's rights and rules. */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { errorHandler } from '../../middleware/errorHandler';
import { apiRoutes } from '../../routes';
import { PROJECT_PERMISSIONS, TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { createToken } from '../apiTokens/apiToken.service';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { User } from '../auth/user.model';
import { CalendarEvent } from '../calendar/models/calendarEvent.model';
import { Comment } from '../comments/comment.model';
import { CoreCompanySettings } from '../core/models/coreCompanySettings.model';
import { HrmsEmployee } from '../hrms/models/hrmsEmployee.model';
import { HrmsLeaveRequest } from '../hrms/models/hrmsLeaveRequest.model';
import { HrmsHoliday } from '../hrms/models/hrmsPolicy.model';
import { Issue } from '../issues/issue.model';
import { IssueHistory } from '../issues/issueHistory.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { getDefaultEstimateApprovalRules } from '../projectRules/projectRules.defaultPack';
import { Project } from '../projects/project.model';
import { ProjectMember } from '../projects/projectMember.model';
import { ResourceAllocation } from '../resources/models/resourceAllocation.model';
import { Role } from '../roles/role.model';
import { ServiceTicket } from '../service-desk/models/serviceTicket.model';
import { StageEstimate } from '../stageEstimates/stageEstimate.model';
import { TimesheetSubmission } from './timesheetApproval';
import { buildDay, DEFAULT_WEIGHTS, share, type Signal } from './timesheetDraft';
import { WorkLog } from './workLog.model';

jest.mock('../../services/email.service', () => new Proxy({}, { get: (_t, n) => (n === '__esModule' ? true : n === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.setTimeout(120_000);

const P = PROJECT_PERMISSIONS;
// A past week: Monday 7 to Sunday 13 December 2026 is compared with the real clock, so use one that is always over.
const WEEK = '2025-12-08';
const at = (day: string, time = '10:00') => new Date(`${day}T${time}:00Z`);
let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let org = '';
let jo = '';
let shop = '';
const issue: Record<string, string> = {};
const token: Record<string, string> = {};

async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token[who]}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}
const draftOf = async (who = 'jo') => Object.fromEntries((await call(who, 'GET', `/timesheet/draft?week=${WEEK}`)).body.data.days.map((d: any) => [d.date.slice(8), d]));

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await WorkLog.init();
  const app = express();
  app.use(express.json());
  app.use('/api', apiRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  org = String((await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() }))._id);
  await CoreCompanySettings.create({ taskflowOrganizationId: org, companyName: 'Co', timezone: 'UTC' });
  const role = await Role.create({ name: 'dev', permissions: [TASK_FLOW_PERMISSIONS.TASKFLOW.TIMESHEET.SUBMIT] });
  const person = async (key: string, name: string) => {
    const u = await User.create({ name, email: `${key}@demo.test`, password: 'x'.repeat(20), roleId: role._id, mustChangePassword: false });
    await OrganizationMember.create({ organization: org, user: u._id, role: 'org_member', status: 'active' });
    token[key] = (await createToken(String(u._id), org, { name: 't' })).token;
    return String(u._id);
  };
  jo = await person('jo', 'Jo Park');
  const tara = await person('tara', 'Tara Lead');
  const statuses = [{ id: 'todo', name: 'To Do', order: 0 }, { id: 'dev', name: 'In Progress', order: 1, userInLane: 'dev' }, { id: 'done', name: 'Done', order: 2, isClosed: true }];
  const project = async (key: string) => String((await Project.create({ name: `${key} project`, key, lead: tara, taskflowOrganizationId: org, statuses, githubRepo: `co/${key.toLowerCase()}`, projectRules: getDefaultEstimateApprovalRules(), rulesEnforcementMode: 'enforce' } as never) as unknown as { _id: unknown })._id);
  shop = await project('SHOP');
  const closed = await project('CLOSED');
  await ProjectMember.create({ project: shop, user: jo, permissions: [P.ISSUE.ISSUE.READ, P.WORK_LOG.WORK_LOG.READ, P.WORK_LOG.WORK_LOG.CREATE] });
  await ProjectMember.create({ project: closed, user: jo, permissions: [P.ISSUE.ISSUE.READ] });
  const make = async (key: string, projectId: string, more = {}) => (issue[key] = String((await Issue.create({ key, title: `Title ${key}`, type: 'Task', status: 'In Progress', priority: 'Medium', reporter: tara, project: projectId, ...more } as never) as unknown as { _id: unknown })._id));
  const link = (ref: string, day: string, author: string) => ({ kind: 'commit', ref, url: 'https://example.test', title: 'x', author, at: at(day) });
  await make('SHOP-1', shop, { assignee: jo, devLinks: [link('a', '2025-12-09', 'jo-codes'), link('b', '2025-12-09', 'jo-codes'), link('c', '2025-12-09', 'JO-CODES'), link('d', '2025-12-09', 'someone')] });
  await make('SHOP-2', shop);
  await make('CLOSED-1', closed);
  const moved = (key: string, to: string, day: string, time?: string) => IssueHistory.create({ issue: issue[key], author: jo, action: 'field_change', field: 'status', fromValue: 'To Do', toValue: to, createdAt: at(day, time) });
  await moved('SHOP-1', 'In Review', '2025-12-09', '11:00');
  await moved('SHOP-2', 'Done (PR 4 merged)', '2025-12-09');
  await moved('CLOSED-1', 'Done', '2025-12-09');
  await moved('SHOP-2', 'In Progress', '2025-12-11');
  await Comment.create({ issue: issue['SHOP-2'], author: jo, body: 'hi', createdAt: at('2025-12-08', '09:00') });
  await ServiceTicket.create({ taskflowOrganizationId: org, subject: 'Login fails', projectId: shop, comments: [{ authorId: jo, body: 'On it', createdAt: at('2025-12-08', '09:30') }] });
  await CalendarEvent.create({ taskflowOrganizationId: org, title: 'Sprint planning', start: at('2025-12-08', '11:00'), end: at('2025-12-08', '12:00'), projectId: shop, attendeeIds: [jo] });
  const employee = (await HrmsEmployee.create({ taskflowOrganizationId: org, userId: jo, name: 'Jo Park', email: 'jo@demo.test', status: 'active', employeeCode: 'E1', joinedDate: at('2025-01-01') } as never)) as unknown as { _id: string };
  await HrmsHoliday.create({ taskflowOrganizationId: org, name: 'Founders day', date: at('2025-12-10', '00:00') });
  await HrmsLeaveRequest.create({ taskflowOrganizationId: org, employeeId: employee._id, status: 'approved', startDate: at('2025-12-12', '00:00'), endDate: at('2025-12-12', '00:00'), days: 1 });
  await StageEstimate.create({ issue: issue['SHOP-1'], project: shop, laneId: 'dev', assigneeId: jo, minutes: 60, state: 'approved', submittedBy: jo });
});
afterAll(async () => {
  await new Promise((r) => setTimeout(r, 300));
  await flushAuditLogs();
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});

it('shares time fairly and never makes up more than fits', () => {
  expect(share(100, [1, 1, 1])).toEqual([30, 30, 30]);
  const s = (issueId: string, kind: Signal['kind'] = 'commit'): Signal => ({ kind, issueId, projectId: 'p', at: 600 });
  const day = (signals: Signal[], target: number, percent = 0) => buildDay({ date: 'd', target, logged: new Map(), meetings: [], signals, planned: percent ? [{ projectId: 'p', projectName: 'P', percent, fallbackIssueId: 'f' }] : [], weights: { ...DEFAULT_WEIGHTS, comment: 0 } });
  expect(day([s('a'), s('a'), s('b')], 60).reduce((sum, e) => sum + e.minutes, 0)).toBe(60);
  expect(day([s('a')], 480).map((e) => e.minutes)).toEqual([45]);
  expect(day([s('a')], 480, 50)[0]).toMatchObject({ minutes: 240, ready: true, reasons: ['1 commit', 'Planned 50% on P'] });
  expect(day([], 480, 50)[0]).toMatchObject({ source: 'planned', issueId: 'f', minutes: 240, ready: false });
  expect(day([s('a', 'comment')], 480)).toEqual([]);
});

it('drafts the week with reasons, leaves out days off, and logs nothing by itself', async () => {
  expect((await call('jo', 'PUT', '/timesheet/draft/github-name', { githubName: '@jo-codes' })).body.data).toEqual({ githubName: 'jo-codes' });
  const d = await draftOf();
  const [tue] = d['09'].entries;
  expect(d['09'].entries).toHaveLength(1);
  expect(tue).toMatchObject({ issue: { key: 'SHOP-1' }, minutes: 165, ready: true, description: '3 commits, moved to In Review', lane: { id: 'dev', left: 60 } });
  expect(d['09']).toMatchObject({ target: 480, quiet: 'afternoon' });
  expect(d['09'].notes[0]).toContain("can't log time in the project of CLOSED-1");
  const mon = Object.fromEntries(d['08'].entries.map((e: any) => [e.source + (e.issue ? '' : '?'), e]));
  expect(mon['meeting?']).toMatchObject({ minutes: 60, ready: false, projectId: shop, description: 'Sprint planning' });
  expect(mon.activity).toMatchObject({ issue: { key: 'SHOP-2' }, minutes: 15, reasons: ['1 comment'] });
  expect(mon['activity?']).toMatchObject({ ready: false, reasons: ['replied on ticket "Login fails"'] });
  expect(d['10']).toMatchObject({ state: 'off', offReason: 'Holiday: Founders day', entries: [] });
  expect(d['12']).toMatchObject({ state: 'off', offReason: 'On leave', entries: [] });
  expect(d['13'].offReason).toBe('Day off');
  expect(await WorkLog.countDocuments()).toBe(0);
  // Tara sees only Tara's own week.
  expect(Object.values(await draftOf('tara')).flatMap((x: any) => x.entries)).toEqual([]);
});

it('logs what is accepted, once, under the project rules, and locks with the week', async () => {
  const before = await draftOf();
  const tue = before['09'].entries[0];
  const meeting = before['08'].entries.find((e: any) => e.source === 'meeting');
  const entry = (e: any, date: string, more = {}) => ({ key: e.key, date, issueId: e.issue?.id, minutes: e.minutes, description: e.description, billable: true, laneId: e.lane?.id, ...more });
  const accept = (entries: unknown[], who = 'jo') => call(who, 'POST', '/timesheet/draft/accept', { weekStart: WEEK, entries });

  // Over the approved estimate: the project's own rule asks for a reason.
  const refused = await accept([entry(tue, '2025-12-09')]);
  expect(refused.body.data).toMatchObject({ logged: 0, failed: 1 });
  const other = await accept([entry(tue, '2025-12-09', { issueId: issue['CLOSED-1'] }), entry(tue, '2025-12-20')]);
  expect(other.body.data.results.map((r: any) => r.message)).toEqual(['You can’t log time on this issue', 'The day is not in this week']);
  expect(await WorkLog.countDocuments()).toBe(0);

  const good = [entry(tue, '2025-12-09', { overrunReason: 'Harder than planned' }), entry(meeting, '2025-12-08', { issueId: issue['SHOP-2'] })];
  const twice = await Promise.all([accept(good), accept(good)]);
  expect(twice.map((r) => r.body.data.failed)).toEqual([0, 0]);
  const logs = await WorkLog.find().sort({ date: 1 }).lean();
  expect(logs.map((l) => [String(l.author), l.minutesSpent, l.approvalStatus, l.date.toISOString()])).toEqual([
    [jo, 60, 'draft', '2025-12-08T00:00:00.000Z'],
    [jo, 165, 'draft', '2025-12-09T00:00:00.000Z'],
  ]);
  const after = await draftOf();
  expect(after['09']).toMatchObject({ logged: 165, entries: [] });
  expect(after['08'].entries.some((e: any) => e.source === 'meeting')).toBe(false);

  await ResourceAllocation.create({ taskflowOrganizationId: org, userId: jo, projectId: shop, percent: 100, startDate: at('2025-12-11', '00:00'), billable: false });
  const planned = await draftOf();
  expect(planned['11'].entries[0]).toMatchObject({ issue: { key: 'SHOP-2' }, minutes: 480, billable: false, reasons: ['moved to In Progress', 'Planned 100% on SHOP project'] });

  expect((await call('jo', 'POST', '/timesheet/approvals/submit', { weekStart: WEEK })).status).toBe(200);
  expect(await TimesheetSubmission.findOne().lean()).toMatchObject({ status: 'submitted', totalMinutes: 225 });
  expect((await accept([entry(tue, '2025-12-11')])).status).toBe(409);
  expect((await draftOf())['11'].entries).toEqual([]);
});

it('refuses new time in a submitted or approved week, from an issue too, and opens again once returned (AUT-237)', async () => {
  await ProjectMember.updateOne({ project: shop, user: jo }, { $addToSet: { permissions: P.WORK_LOG.WORK_LOG.UPDATE } });
  const log = (date: string) => call('jo', 'POST', `/issues/${issue['SHOP-2']}/work-logs`, { minutesSpent: 30, date });
  const inWeek = await log('2025-12-11');
  expect(inWeek.status).toBe(409);
  expect(inWeek.body.message).toMatch(/waiting for approval/);
  await TimesheetSubmission.updateOne({}, { $set: { status: 'approved' } });
  expect((await log('2025-12-11')).body.message).toMatch(/already approved/);
  // Moving time from an open week into the approved one is refused as well.
  const next = await log('2025-12-15');
  expect(next.status).toBe(201);
  const moved = await call('jo', 'PATCH', `/issues/${issue['SHOP-2']}/work-logs/${next.body.data._id}`, { date: '2025-12-11' });
  expect(moved.status).toBe(409);
  expect((await WorkLog.findById(next.body.data._id).lean())?.date.toISOString()).toBe('2025-12-15T00:00:00.000Z');
  expect(await WorkLog.countDocuments({ date: { $gte: new Date('2025-12-08'), $lt: new Date('2025-12-15') } })).toBe(2);
  // A returned week can be changed again.
  await TimesheetSubmission.updateOne({}, { $set: { status: 'rejected' } });
  expect((await log('2025-12-11')).status).toBe(201);
  expect((await call('jo', 'PATCH', `/issues/${issue['SHOP-2']}/work-logs/${next.body.data._id}`, { date: '2025-12-11' })).status).toBe(200);
});

it('finds issues only where time may be logged', async () => {
  expect((await call('jo', 'GET', '/timesheet/draft/issues?q=title')).body.data.map((i: any) => i.key).sort()).toEqual(['SHOP-1', 'SHOP-2']);
  expect((await call('jo', 'GET', '/timesheet/draft?week=nonsense')).status).toBe(400);
});
