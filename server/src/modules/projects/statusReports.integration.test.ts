/** AUT-103: status reports drafted on a schedule, the reminder, and publishing to the customer. */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../../config/env';
import { errorHandler } from '../../middleware/errorHandler';
import { apiRoutes } from '../../routes';
import { sendCustomerEmail } from '../../services/email.service';
import { PROJECT_PERMISSIONS } from '../../shared/constants/permissions';
import { createToken } from '../apiTokens/apiToken.service';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { User } from '../auth/user.model';
import { CoreCompanySettings } from '../core/models/coreCompanySettings.model';
import { CustomerOrg } from '../customer-portal/customer-org/customerOrg.model';
import { CustomerProjectMapping } from '../customer-portal/customer-project-mapping/customerProjectMapping.model';
import { CustomerRole } from '../customer-portal/customer-role/customerRole.model';
import { CustomerUser } from '../customer-portal/customer-user/customerUser.model';
import { Issue } from '../issues/issue.model';
import { IssueHistory } from '../issues/issueHistory.model';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { Project } from './project.model';
import { ProjectMember } from './projectMember.model';
import { ProjectReportSchedule, ProjectRisk, ProjectStatusReport, draftScheduledReports, lastDueDay, periodOf } from './statusReports.service';

jest.mock('../../services/email.service', () => new Proxy({}, { get: (t: Record<string, unknown>, name: string) => (name === '__esModule' ? true : ['tfEmailWrap', 'escapeHtml', 'tfCta'].includes(name) ? (s: string) => s : (t[name] ??= jest.fn().mockResolvedValue(undefined))) }));
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

const SR = PROJECT_PERMISSIONS.STATUS_REPORT.STATUS_REPORT;
let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let org: string;
let projectId: string;
const id: Record<string, string> = {};
const token: Record<string, string> = {};

async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token[who]}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}
const url = (tail = '') => `/projects/${projectId}/governance/status-reports${tail}`;
const reminders = () => (notifyUser as jest.Mock).mock.calls.map(([n]) => n).filter((n) => n.eventKey === 'status_report_ready');
/** A weekly Friday schedule chosen well before the dates used here. */
const weekly = (extra = {}) => ProjectReportSchedule.create({ project: projectId, frequency: 'weekly', weekday: 5, since: '2026-01-01', ...extra });
/** Friday 11 December 2026, 10:00 in Kolkata. */
const FRIDAY = new Date('2026-12-11T04:30:00Z');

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
  await flushAuditLogs();
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  await Promise.all([ProjectStatusReport.syncIndexes(), ProjectReportSchedule.syncIndexes()]);
  jest.clearAllMocks();
  const by = new mongoose.Types.ObjectId();
  org = String((await Organization.create({ name: 'Co', slug: 'co', createdBy: by }))._id);
  await CoreCompanySettings.create({ taskflowOrganizationId: org, companyName: 'Co', timezone: 'Asia/Kolkata' });
  for (const name of ['priya', 'dev', 'outsider']) {
    const u = await User.create({ email: `${name}@co.test`, name, password: 'Passw0rd!x', mustChangePassword: false });
    id[name] = String(u._id);
    await OrganizationMember.create({ organization: org, user: u._id, role: 'org_member', status: 'active' });
    token[name] = (await createToken(id[name], org, { name: 't' })).token;
  }
  projectId = String((await Project.create({ name: 'Shop', key: 'SHOP', lead: id.priya, taskflowOrganizationId: org, statuses: [{ id: 'o', name: 'Open', order: 0 }, { id: 'd', name: 'Done', order: 1, isClosed: true }] }))._id);
  await ProjectMember.create({ project: projectId, user: id.priya, permissions: [SR.READ, SR.MANAGE] });
  await ProjectMember.create({ project: projectId, user: id.dev, permissions: [SR.READ] });
  const customerOrg = await CustomerOrg.create({ name: 'Northwind', slug: 'nw', contactEmail: 'hi@nw.test', taskflowOrganizationId: org, createdBy: by });
  id.customerOrg = String(customerOrg._id);
  await CustomerProjectMapping.create({ customerOrgId: customerOrg._id, projectId, mappedBy: by });
  const role = await CustomerRole.create({ customerOrgId: customerOrg._id, name: 'Viewer', permissions: [] });
  const omar = await CustomerUser.create({ customerOrgId: customerOrg._id, name: 'Omar', email: 'omar@nw.test', password: 'Passw0rd!x', roleId: role._id, status: 'active' });
  token.omar = jwt.sign({ sub: String(omar._id), userType: 'customer', type: 'access' }, env.jwtSecret, { expiresIn: '1h' });
});

async function closedIssue(n: number, at: string) {
  const issue = await Issue.create({ title: `Job ${n}`, key: `SHOP-${n}`, project: projectId, reporter: id.priya, status: 'Done', type: 'Task', priority: 'Medium' });
  await IssueHistory.collection.insertOne({ issue: issue._id, author: new mongoose.Types.ObjectId(id.priya), action: 'field_change', field: 'status', fromValue: 'Open', toValue: 'Done', createdAt: new Date(at) });
}

it('works out due days and periods', () => {
  const fri = { frequency: 'weekly', weekday: 5 };
  expect([lastDueDay(fri, '2026-12-11'), lastDueDay(fri, '2026-12-17')]).toEqual(['2026-12-11', '2026-12-11']);
  expect(periodOf(fri, '2026-12-11')).toEqual({ start: '2026-12-04', end: '2026-12-10' });
  const last = { frequency: 'monthly', monthDay: 31 };
  expect([lastDueDay(last, '2027-02-28'), lastDueDay(last, '2027-02-27'), lastDueDay(last, '2027-01-05')]).toEqual(['2027-02-28', '2027-01-31', '2026-12-31']);
  expect(periodOf({ frequency: 'monthly', monthDay: 1 }, '2027-01-01')).toEqual({ start: '2026-12-01', end: '2026-12-31' });
});

it('drafts one report a week with the content filled in, and tells the lead once', async () => {
  await weekly();
  await closedIssue(1, '2026-12-03T18:25:00Z'); // 23:55 on the 3rd in Kolkata: the week before
  await closedIssue(2, '2026-12-03T18:35:00Z'); // 00:05 on the 4th
  await closedIssue(3, '2026-12-10T18:25:00Z'); // 23:55 on the 10th
  await closedIssue(4, '2026-12-10T18:35:00Z'); // 00:05 on the 11th: next week's
  await ProjectRisk.create({ project: projectId, title: 'Vendor late', mitigation: 'Weekly call' });

  await Promise.all([draftScheduledReports(FRIDAY), draftScheduledReports(FRIDAY)]);
  expect(await draftScheduledReports(new Date('2026-12-13T10:00:00Z'))).toBe(0);
  const [report, ...more] = await ProjectStatusReport.find().lean();
  expect(more).toHaveLength(0);
  expect(report).toMatchObject({ scheduledFor: '2026-12-11', health: 'amber', shareWithCustomer: true, accomplishments: '- SHOP-2 Job 2\n- SHOP-3 Job 3', risksAndIssues: '- Vendor late: Weekly call' });
  expect(report.metrics).toMatchObject({ completed: 2, openRisks: 1 });
  expect([report.periodStart, report.periodEnd].map((d) => d.toISOString().slice(0, 10))).toEqual(['2026-12-04', '2026-12-10']);
  expect(report.publishedAt).toBeUndefined();
  expect(reminders()).toHaveLength(1);
  expect(reminders()[0]).toMatchObject({ userId: id.priya, title: 'Status report for Shop is ready to review', link: `/projects/${projectId}/governance?report=${report._id}` });

  // The customer sees it only once it is published.
  expect((await call('omar', 'GET', '/customer/status-reports')).body.data).toEqual([]);
  await call('priya', 'PATCH', url(`/${report._id}`), { publish: true, summary: 'Good week' });
  const shared = (await call('omar', 'GET', '/customer/status-reports')).body.data;
  expect(shared).toHaveLength(1);
  expect(shared[0]).toMatchObject({ summary: 'Good week' });
  expect(shared[0].scheduledFor).toBeUndefined();
  expect(sendCustomerEmail).not.toHaveBeenCalled();

  expect(await draftScheduledReports(new Date('2026-12-18T04:30:00Z'))).toBe(1);
  expect(await ProjectStatusReport.countDocuments()).toBe(2);
});

it('starts with the next due day, and skips archived projects, periods already written up and schedules that are off', async () => {
  await weekly({ since: '2026-12-12' });
  expect(await draftScheduledReports(new Date('2026-12-13T10:00:00Z'))).toBe(0);
  await ProjectReportSchedule.updateOne({}, { since: '2026-01-01' });
  await Project.updateOne({ _id: projectId }, { archived: true });
  expect(await draftScheduledReports(FRIDAY)).toBe(0);
  await Project.updateOne({ _id: projectId }, { archived: false });
  await call('priya', 'POST', url(), { title: 'Mine', periodStart: '2026-12-04', periodEnd: '2026-12-10' });
  expect(await draftScheduledReports(FRIDAY)).toBe(0);
  await ProjectStatusReport.deleteMany({});
  await ProjectReportSchedule.updateOne({}, { frequency: 'off' });
  expect(await draftScheduledReports(FRIDAY)).toBe(0);
  await ProjectReportSchedule.updateOne({}, { frequency: 'weekly' });
  expect(await draftScheduledReports(FRIDAY)).toBe(1);
});

it('reminds the chosen people, or the lead when none of them is left', async () => {
  await weekly({ reminderUserIds: [id.dev] });
  await draftScheduledReports(FRIDAY);
  expect(reminders().map((n) => n.userId)).toEqual([id.dev]);
  await User.updateOne({ _id: id.dev }, { enabled: false });
  await draftScheduledReports(new Date('2026-12-18T04:30:00Z'));
  expect(reminders().map((n) => n.userId)).toEqual([id.dev, id.priya]);
});

it('emails the customer once when a shared report is published, if asked', async () => {
  const draft = (await call('priya', 'POST', url(), { title: 'A', periodStart: '2026-12-04', periodEnd: '2026-12-10', shareWithCustomer: true, emailCustomer: true })).body.data;
  expect(draft.emailed).toBe(0);
  const publish = { publish: true, emailCustomer: true };
  expect((await call('priya', 'PATCH', url(`/${draft._id}`), publish)).body.data.emailed).toBe(1);
  expect((await call('priya', 'PATCH', url(`/${draft._id}`), publish)).body.data.emailed).toBe(0);
  expect((await call('priya', 'POST', url(), { title: 'Internal', periodStart: '2026-12-04', periodEnd: '2026-12-10', ...publish })).body.data.emailed).toBe(0);
  expect((sendCustomerEmail as jest.Mock).mock.calls.map((c) => c[0])).toEqual(['omar@nw.test']);
});

it('the schedule is checked, and only people who manage reports can change it', async () => {
  expect((await call('dev', 'GET', url('/schedule'))).body.data).toMatchObject({ frequency: 'off', nextDue: null, customerOrgs: 1 });
  expect((await call('dev', 'PUT', url('/schedule'), { frequency: 'weekly' })).status).toBe(403);
  for (const bad of [{ frequency: 'daily' }, { weekday: 7 }, { monthDay: 0 }, { reminderUserIds: [id.outsider] }, { reminderUserIds: ['x'] }]) expect((await call('priya', 'PUT', url('/schedule'), bad)).status).toBe(400);
  const saved = await call('priya', 'PUT', url('/schedule'), { frequency: 'monthly', monthDay: 15, reminderUserIds: [id.priya, id.dev] });
  expect(saved.status).toBe(200);
  expect(saved.body.data.nextDue).toMatch(/-15$/);
  const since = (await ProjectReportSchedule.findOne().lean())!.since;
  expect(since).toMatch(/^\d{4}-\d\d-\d\d$/);
  // Changing who is told does not restart the schedule.
  await ProjectReportSchedule.updateOne({}, { since: '2026-01-01' });
  await call('priya', 'PUT', url('/schedule'), { reminderUserIds: [] });
  expect((await ProjectReportSchedule.findOne().lean())!.since).toBe('2026-01-01');
});

it('a risk owner is told about the risk with a link that opens the risk register (AUT-231)', async () => {
  const RK = PROJECT_PERMISSIONS.RISK.RISK;
  await ProjectMember.updateOne({ project: projectId, user: id.priya }, { $addToSet: { permissions: { $each: [RK.READ, RK.MANAGE] } } });
  const made = await call('priya', 'POST', `/projects/${projectId}/governance/risks`, { title: 'Vendor late', ownerId: id.dev });
  expect(made.status).toBe(200);
  const notices = (notifyUser as jest.Mock).mock.calls.map(([n]) => n).filter((n) => n.title === 'Risk assigned: Vendor late');
  expect(notices).toEqual([expect.objectContaining({ userId: id.dev, link: `/projects/${projectId}/governance?tab=risks` })]);
});

it('a new owner set later is told too, but not when the owner stays the same or sets it themselves (AUT-355)', async () => {
  const RK = PROJECT_PERMISSIONS.RISK.RISK;
  await ProjectMember.updateOne({ project: projectId, user: id.priya }, { $addToSet: { permissions: { $each: [RK.READ, RK.MANAGE] } } });
  const made = await call('priya', 'POST', `/projects/${projectId}/governance/risks`, { title: 'Late API' });
  const riskUrl = `/projects/${projectId}/governance/risks/${made.body.data._id}`;
  const told = () => (notifyUser as jest.Mock).mock.calls.map(([n]) => n).filter((n) => n.title === 'Risk assigned: Late API');
  (notifyUser as jest.Mock).mockClear();

  expect((await call('priya', 'PATCH', riskUrl, { ownerId: id.dev })).status).toBe(200);
  expect(told()).toEqual([expect.objectContaining({ userId: id.dev, link: `/projects/${projectId}/governance?tab=risks` })]);

  (notifyUser as jest.Mock).mockClear();
  await call('priya', 'PATCH', riskUrl, { ownerId: id.dev, title: 'Late API' });
  await call('priya', 'PATCH', riskUrl, { ownerId: id.priya });
  expect(told()).toEqual([]);
});
