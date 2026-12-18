/**
 * AUT-106: the company risk radar. Real records, the real routes and real permissions; people follow the office
 * script: Carl runs the company, Hana is HR, Priya manages projects and the developer Devi, Sara owns Northwind.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../../config/env';
import { errorHandler } from '../../middleware/errorHandler';
import { apiRoutes } from '../../routes';
import { sendCustomerEmail } from '../../services/email.service';
import { PROJECT_PERMISSIONS, TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { createToken } from '../apiTokens/apiToken.service';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { User } from '../auth/user.model';
import { BillingInvoice } from '../billing/models/billingInvoice.model';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { CrmActivity } from '../crm/models/crmActivity.model';
import { CrmContract } from '../crm/models/crmContract.model';
import { HrmsEmployee } from '../hrms/models/hrmsEmployee.model';
import { HrmsJobChange } from '../hrms/models/hrmsJobChange.model';
import { HrmsOvertime } from '../hrms/models/hrmsOvertime.model';
import { HrmsPayrollRun } from '../hrms/models/hrmsPayroll.model';
import { Issue } from '../issues/issue.model';
import { BankAccount, JournalEntry } from '../ledger/ledger.models';
import { Milestone } from '../milestones/milestone.model';
import { Notification } from '../notifications/notification.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { Project } from '../projects/project.model';
import { ProjectMember } from '../projects/projectMember.model';
import { ProjectStatusReport } from '../projects/statusReports.service';
import { ReminderLog } from '../reminders/reminderLog.model';
import { ChangeRequest } from '../requirements/requirement.models';
import { ResourceAllocation } from '../resources/models/resourceAllocation.model';
import { ResourceTeam } from '../resources/models/resourceTeam.model';
import { Role } from '../roles/role.model';
import { ServiceTicket } from '../service-desk/models/serviceTicket.model';
import { WorkLog } from '../workLogs/workLog.model';
import { runRiskRadar } from './radar.jobs';
import { RadarDay } from './radar.models';
import { registerRiskSignal, unregisterRiskSignal } from './radar.registry';
import { radarDay, takeSnapshot } from './radar.service';

jest.mock('../../services/email.service', () => ({ ...jest.requireActual('../../services/email.service'), sendCustomerEmail: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const T = TASK_FLOW_PERMISSIONS.TASKFLOW;
const P = PROJECT_PERMISSIONS;
const ROLES: Record<string, string[]> = {
  carl: [T.PLATFORM.EXECUTIVE.READ, T.PLATFORM.PROFITABILITY.READ, T.PROJECT.LIST_ALL, T.CRM.ACCOUNT.READ, T.CRM.ACCOUNT.LIST, T.CRM.CONTRACT.LIST, T.SERVICE.TICKET.LIST, T.BILLING.INVOICE.LIST, T.HR.EMPLOYEE.LIST, T.HR.SALARY.READ, T.HR.SCOPE.ALL, T.RADAR.MANAGE],
  hana: [T.RADAR.READ, T.HR.EMPLOYEE.LIST, T.HR.SCOPE.ALL], // HR without pay
  priya: [T.RADAR.READ], // manages Devi and the shop; no HR, CRM or money rights
  devi: [T.RADAR.READ], // the developer
  sara: [T.RADAR.READ, T.CRM.ACCOUNT.READ, T.CRM.ACCOUNT.LIST], // owns Northwind, no billing or support
  omar: [], // no radar at all
};
type Risk = { key: string; ring: string; type: string; id: string; title: string; score: number; level: string; link: string; reasons: Array<{ signal: string; text: string; points: number }>; owner: { name: string } | null; trend: { change: number } | null; departments: string[]; teamIds: string[]; followUps: number };

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let org: string;
const id: Record<string, string> = {};
const employee: Record<string, string> = {};
const token: Record<string, string> = {};
let shop: string;
let northwind: string;
let invoice: string;

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000);
const midnight = (offset: number) => new Date(`${day(offset).toISOString().slice(0, 10)}T00:00:00Z`);

async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token[who]}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}
async function radar(who: string) {
  const res = await call(who, 'GET', '/radar?fresh=1');
  if (res.status !== 200) throw new Error(`${res.status} ${res.body.message}`);
  return res.body.data as { risks: Risk[]; failed: string[]; teams: Array<{ name: string }>; canManage: boolean };
}
const find = (risks: Risk[], ring: string, recordId: string) => risks.find((r) => r.ring === ring && r.id === recordId);
const texts = (r?: Risk) => (r?.reasons ?? []).map((x) => x.text);
const signals = (r?: Risk) => (r?.reasons ?? []).map((x) => x.signal).sort();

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

/** The office script's company, in trouble. */
beforeEach(async () => {
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  await Promise.all([ReminderLog.syncIndexes(), RadarDay.syncIndexes()]);
  (sendCustomerEmail as jest.Mock).mockClear();
  org = String((await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() }))._id);
  const own = { taskflowOrganizationId: org };
  for (const [name, permissions] of Object.entries(ROLES)) {
    const role = await Role.create({ name, permissions });
    const u = await User.create({ email: `${name}@co.test`, name, password: 'Passw0rd!x', mustChangePassword: false, roleId: role._id });
    id[name] = String(u._id);
    await OrganizationMember.create({ organization: org, user: u._id, role: 'org_member', status: 'active' });
    token[name] = (await createToken(id[name], org, { name: 't' })).token;
  }
  const hire = async (name: string, more: Record<string, unknown> = {}) => {
    employee[name] = String((await HrmsEmployee.create({ ...own, name, userId: id[name], employeeCode: name, joinedDate: day(-30), department: 'Delivery', status: 'active', ...more }))._id);
  };
  await hire('carl', { department: 'Board' });
  await hire('priya', { managerId: employee.carl });
  await hire('devi', { managerId: employee.priya, joinedDate: day(-900), annualCtc: 60_000, hourlyCostRate: 100 });

  northwind = String((await CrmAccount.create({ ...own, name: 'Northwind Traders', type: 'client', ownerId: id.sara }))._id);
  shop = String((await Project.create({ ...own, name: 'Northwind shop', key: 'SHOP', lead: id.priya, crmAccountId: northwind }))._id);
  await ProjectMember.create({ project: shop, user: id.priya, permissions: [P.ISSUE.ISSUE.READ] });
  await CrmContract.create({ ...own, title: 'Northwind build', accountId: northwind, projectId: shop, kind: 'msa', value: 5000, currency: 'USD', billingCycle: 'one_time', startDate: day(-100), endDate: day(300), status: 'active' } as never);
  // 60 hours at 100 an hour on a 5,000 contract.
  const issue = await new Issue({ project: shop, key: 'SHOP-1', title: 'Cart', type: 'Task', status: 'Todo', priority: 'Medium', reporter: id.priya }).save();
  await WorkLog.create({ issue: issue._id, author: id.devi, minutesSpent: 60 * 60, date: day(-50) });
  // Devi is allocated 130% for two months.
  const blog = await new Project({ ...own, name: 'Blog', key: 'BLOG', lead: id.carl }).save();
  for (const [projectId, percent] of [[shop, 80], [blog._id, 50]]) await new ResourceAllocation({ ...own, userId: id.devi, projectId, percent, startDate: midnight(-30), endDate: midnight(60), createdBy: id.carl }).save();
  invoice = String((await new BillingInvoice({ ...own, accountId: northwind, number: 'INV-7', status: 'overdue', issueDate: day(-60), dueDate: midnight(-21), currency: 'USD', subtotal: 1200, taxTotal: 0, total: 1200, amountPaid: 200, lines: [] }).save())._id);
  await CrmActivity.create({ ...own, type: 'call', subject: 'Hello', relatedType: 'account', relatedId: northwind, createdBy: id.sara, completedAt: day(-2) });
});

it('shows Carl the over-allocated developer, the overdue customer and the over-budget project, with reasons', async () => {
  const { risks, failed } = await radar('carl');
  expect(failed).toEqual([]);
  const devi = find(risks, 'people', employee.devi)!;
  expect(devi).toMatchObject({ title: 'devi', owner: { name: 'priya' }, departments: ['Delivery'] });
  expect(texts(devi)).toEqual(expect.arrayContaining([expect.stringMatching(/^130% busy in [78] of 8 weeks/), 'No pay change in 18 months']));
  expect(devi.level).toBe('red');
  const customer = find(risks, 'customers', northwind)!;
  expect(texts(customer)).toEqual(['Invoice INV-7 21 days overdue']);
  expect(customer).toMatchObject({ title: 'Northwind Traders', level: 'amber', owner: { name: 'sara' }, link: `/crm/accounts/${northwind}` });
  const project = find(risks, 'projects', shop)!;
  expect(texts(project)).toEqual(['Cost 6,000 against 5,000 on the contract: 120% used']);
  expect(project).toMatchObject({ title: 'Northwind shop', level: 'red', owner: { name: 'priya' }, link: `/projects/${shop}` });
  expect(texts(find(risks, 'cash', invoice))).toEqual(['USD 1,000 unpaid, 21 days overdue']);
  expect(texts(find(risks, 'cash', shop))[0]).toMatch(/^60 billable hours older than 30 days not invoiced/);
  // Worst first.
  expect(risks.map((r) => r.score)).toEqual([...risks.map((r) => r.score)].sort((a, b) => b - a));
});

describe('nobody sees a risk they could not open', () => {
  it('HR sees people but no projects, customers or cash, and nothing about pay', async () => {
    const { risks, canManage } = await radar('hana');
    expect(canManage).toBe(false);
    expect(new Set(risks.map((r) => r.ring))).toEqual(new Set(['people']));
    expect(signals(find(risks, 'people', employee.devi))).toEqual(['person_overloaded']);
  });

  it('a manager sees their own reports at any depth without HR rights, without pay, and not themselves', async () => {
    await HrmsEmployee.updateOne({ _id: employee.priya }, { $set: { status: 'probation', probationEndDate: midnight(-3) } });
    const { risks } = await radar('priya');
    expect(find(risks, 'people', employee.devi)).toMatchObject({ title: 'devi', link: '/me?tab=team' });
    expect(signals(find(risks, 'people', employee.devi))).toEqual(['person_no_leave', 'person_overloaded']);
    expect(find(risks, 'people', employee.priya)).toBeUndefined();
    // Carl is two levels above Devi; here with no HR rights at all.
    await Role.updateOne({ name: 'carl' }, { $set: { permissions: [T.RADAR.READ] } });
    const top = (await radar('carl')).risks;
    expect(top.map((r) => r.title).sort()).toEqual(['devi', 'priya']);
    expect(texts(find(top, 'people', employee.priya))).toContain('Probation ended 3 days ago without a decision');
    // A new manager counts at once, and the old one no longer does.
    await HrmsEmployee.updateOne({ _id: employee.devi }, { $set: { managerId: employee.carl } });
    expect((await call('priya', 'GET', '/radar')).body.data.risks.filter((r: Risk) => r.ring === 'people')).toEqual([]);
  });

  it('the person never sees their own risks, whatever their rights', async () => {
    expect((await radar('devi')).risks).toEqual([]);
    await User.updateOne({ _id: id.devi }, { $set: { role: 'admin' } });
    const { risks } = await radar('devi');
    expect(find(risks, 'people', employee.devi)).toBeUndefined();
    expect(find(risks, 'projects', shop)).toBeDefined();
    expect((await call('devi', 'GET', `/radar/risks/people/employee/${employee.devi}`)).status).toBe(404);
  });

  it('HR with team reach sees only its team', async () => {
    await Role.updateOne({ name: 'hana' }, { $set: { permissions: [T.RADAR.READ, T.HR.EMPLOYEE.LIST, T.HR.SCOPE.TEAM] } });
    expect((await radar('hana')).risks).toEqual([]);
  });

  it('a project member sees the project but no money, and the score leaves out what is hidden', async () => {
    await Milestone.create({ project: shop, name: 'Beta', dueDate: midnight(-12), status: 'open' });
    const mine = find((await radar('priya')).risks, 'projects', shop)!;
    expect(texts(mine)).toEqual(['Beta is 12 days late']);
    const carls = find((await radar('carl')).risks, 'projects', shop)!;
    expect(signals(carls)).toEqual(['project_behind_plan', 'project_over_budget']);
    expect(carls.score).toBeGreaterThan(mine.score);
    expect(JSON.stringify(await radar('priya'))).not.toMatch(/budget|5,000|INV-7/i);
  });

  it('status reports and change requests follow the project permission', async () => {
    await ProjectStatusReport.create({ project: shop, title: 'W1', periodStart: day(-7), periodEnd: day(0), health: 'red', publishedAt: day(-1) });
    await ChangeRequest.create([1, 2].map((n) => ({ project: shop, key: `CR-${n}`, title: 'More', status: 'pending', scheduleImpactDays: 5, createdBy: id.priya })));
    expect(find((await radar('priya')).risks, 'projects', shop)).toBeUndefined();
    await ProjectMember.updateOne({ project: shop, user: id.priya }, { $set: { permissions: [P.ISSUE.ISSUE.READ, P.STATUS_REPORT.STATUS_REPORT.READ, P.REQUIREMENT.REQUIREMENT.READ] } });
    expect(texts(find((await radar('priya')).risks, 'projects', shop))).toEqual([expect.stringMatching(/^Latest status report .* is red$/), '2 change requests in 90 days, adding 10 days']);
  });

  it('an account owner without billing or support rights does not learn of invoices or tickets', async () => {
    await ServiceTicket.create([1, 2, 3].map((n) => ({ taskflowOrganizationId: org, subject: `T${n}`, status: 'open', accountId: northwind, resolutionDueAt: day(-1) })));
    expect((await radar('sara')).risks).toEqual([]);
    await CrmActivity.deleteMany({});
    await CrmAccount.collection.updateOne({ _id: new mongoose.Types.ObjectId(northwind) }, { $set: { createdAt: day(-45) } });
    const { risks } = await radar('sara');
    expect(risks).toHaveLength(1);
    expect(texts(risks[0])).toEqual(['No contact recorded since it was added 45 days ago']);
    expect(texts(find((await radar('carl')).risks, 'customers', northwind))).toEqual(expect.arrayContaining(['3 tickets past SLA', 'Invoice INV-7 21 days overdue']));
  });

  it('needs the radar permission, and managing it needs its own', async () => {
    for (const path of ['/radar', `/radar/risks/projects/project/${shop}`]) expect((await call('omar', 'GET', path)).status).toBe(403);
    expect((await call('hana', 'GET', '/radar/settings')).status).toBe(403);
    expect((await call('hana', 'PUT', '/radar/settings', { redScore: 90 })).status).toBe(403);
  });

  it('another workspace shows nothing of this one', async () => {
    const other = String((await Organization.create({ name: 'Other', slug: 'other', createdBy: id.carl }))._id);
    await OrganizationMember.create({ organization: other, user: id.carl, role: 'org_member', status: 'active' });
    token.carlElsewhere = (await createToken(id.carl, other, { name: 't' })).token;
    expect((await radar('carlElsewhere')).risks).toEqual([]);
    expect((await call('carlElsewhere', 'GET', `/radar/risks/projects/project/${shop}`)).status).toBe(404);
  });
});

describe('the signals', () => {
  it('a budget includes approved changes, and is left alone when an exchange rate is missing', async () => {
    await ChangeRequest.create({ project: shop, key: 'CR-1', title: 'More', status: 'approved', costImpact: 5000, currency: 'USD', createdBy: id.priya });
    expect(find((await radar('carl')).risks, 'projects', shop)).toBeUndefined();
    await ChangeRequest.deleteMany({});
    await CrmContract.updateMany({}, { $set: { currency: 'XXX' } });
    await mongoose.connection.collection('corecompanysettings').insertOne({ taskflowOrganizationId: new mongoose.Types.ObjectId(org), baseCurrencyCode: 'USD' });
    expect(find((await radar('carl')).risks, 'projects', shop)).toBeUndefined();
  });

  it('weighs up a sprintless milestone that burns down too slowly', async () => {
    const m = await Milestone.create({ project: shop, name: 'Launch', baselineStartDate: midnight(-80), dueDate: midnight(20), status: 'open' });
    await Issue.create([1, 2, 3, 4].map((n) => ({ project: shop, key: `SHOP-1${n}`, title: 'x', type: 'Task', status: 'Todo', priority: 'Medium', reporter: id.priya, milestone: m._id })) as never);
    expect(texts(find((await radar('priya')).risks, 'projects', shop))).toEqual([expect.stringMatching(/^Launch is 0% done with (79|80|81)% of its time gone$/)]);
  });

  it('cash: the bank balance against payroll', async () => {
    const ledger = new mongoose.Types.ObjectId();
    await BankAccount.create({ taskflowOrganizationId: org, name: 'Main', ledgerAccountId: ledger, currency: 'USD', active: true } as never);
    await JournalEntry.collection.insertOne({ taskflowOrganizationId: new mongoose.Types.ObjectId(org), status: 'posted', lines: [{ accountId: ledger, debit: 3000, credit: 0 }] } as never);
    await HrmsPayrollRun.collection.insertOne({ taskflowOrganizationId: new mongoose.Types.ObjectId(org), status: 'paid', period: '2026-11', totals: { net: 9000, gross: 10000 } } as never);
    const cash = find((await radar('carl')).risks, 'cash', org)!;
    expect(cash).toMatchObject({ title: 'Company cash', level: 'red', score: 100 });
    expect(texts(cash)).toEqual(['3,000 in the bank, less than the next payroll of about 9,000', '1,000 of 1,000 owed by customers is overdue (100%)']);
  });

  it('people: overtime and a new manager', async () => {
    await HrmsOvertime.collection.insertOne({ taskflowOrganizationId: new mongoose.Types.ObjectId(org), employeeId: new mongoose.Types.ObjectId(employee.devi), workDate: midnight(-3), minutes: 25 * 60, status: 'approved' } as never);
    await HrmsJobChange.create({ taskflowOrganizationId: org, employeeId: employee.devi, kind: 'transfer', to: { managerId: employee.priya }, effectiveDate: midnight(-5), status: 'applied', requestedBy: id.carl });
    expect(texts(find((await radar('priya')).risks, 'people', employee.devi))).toEqual(expect.arrayContaining(['25 hours of overtime in 30 days', `New manager since ${midnight(-5).toISOString().slice(0, 10)}`]));
  });

  it('a check that fails is named, and the others still work', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    registerRiskSignal({ key: 'broken', ring: 'cash', module: 'billing', label: 'Broken check', description: '', weight: 10, collect: () => Promise.reject(new Error('boom')) });
    const { failed, risks } = await radar('carl');
    unregisterRiskSignal('broken');
    log.mockRestore();
    expect(failed).toEqual(['Broken check']);
    expect(risks.length).toBeGreaterThan(3);
  });

  it('filters: the teams of a record come from its people and projects', async () => {
    const t = await ResourceTeam.create({ taskflowOrganizationId: org, name: 'Web', memberIds: [id.devi], projectIds: [shop] });
    const { risks, teams } = await radar('carl');
    expect(teams.map((x) => x.name)).toEqual(['Web']);
    expect(risks.filter((r) => r.teamIds.includes(String(t._id))).map((r) => r.ring).sort()).toEqual(['cash', 'cash', 'customers', 'people', 'projects']);
  });
});

describe('tuning', () => {
  it('weights, limits and levels change the radar; only changes are kept', async () => {
    const put = (body: unknown) => call('carl', 'PUT', '/radar/settings', body);
    expect((await put({ signals: [{ key: 'project_over_budget', weight: 0 }, { key: 'customer_overdue_invoices', params: { days: 30 } }] })).status).toBe(200);
    const { risks } = await radar('carl');
    expect(find(risks, 'projects', shop)).toBeUndefined();
    expect(find(risks, 'customers', northwind)).toBeUndefined();
    const back = await put({ signals: [{ key: 'project_over_budget', weight: 60 }, { key: 'customer_overdue_invoices', params: { days: 1 } }], redScore: 99 });
    expect(back.body.data.signals.find((s: { key: string }) => s.key === 'project_over_budget')).toMatchObject({ weight: 60, defaultWeight: 60 });
    expect((await mongoose.connection.collection('radarsettings').findOne())!.signals).toEqual({});
    expect(find((await radar('carl')).risks, 'projects', shop)!.level).toBe('amber');
  });

  it('refuses nonsense', async () => {
    for (const body of [{ redScore: 0 }, { redScore: 20 }, { amberScore: 60 }, { digestWeekday: 7 }, { signals: [{ key: 'nope', weight: 1 }] }, { signals: [{ key: 'project_over_budget', weight: 101 }] }, { signals: [{ key: 'project_over_budget', params: { warn: 'x' } }] }, { signals: 'x' }, { signals: [null] }]) {
      expect([body, (await call('carl', 'PUT', '/radar/settings', body)).status]).toEqual([body, 400]);
    }
  });
});

describe('trends', () => {
  it('compares with a week ago, per viewer, and keeps a history', async () => {
    const then = await radarDay(org, day(-7));
    await RadarDay.create({ taskflowOrganizationId: org, day: then, signals: ['project_behind_plan', 'person_overloaded', 'customer_overdue_invoices'], rows: [{ record: `people:employee:${employee.devi}`, hits: [{ signal: 'person_overloaded', severity: 0.2 }] }] });
    const { risks } = await radar('carl');
    const devi = find(risks, 'people', employee.devi)!;
    const load = devi.reasons.find((r) => r.signal === 'person_overloaded')!.points;
    // The pay signal was not checked back then, so it does not look like a rise.
    expect(devi.trend).toEqual({ change: load - 11, since: then });
    expect(find(risks, 'customers', northwind)!.trend!.change).toBe(find(risks, 'customers', northwind)!.score);
    expect(find(risks, 'projects', shop)!.trend!.change).toBe(0);
    const one = (await call('carl', 'GET', `/radar/risks/people/employee/${employee.devi}`)).body.data;
    expect(one.history.map((h: { score: number }) => h.score)).toEqual([11, devi.score]);
  });

  it('the nightly run saves one snapshot a day', async () => {
    const now = new Date();
    await runRiskRadar(now);
    await runRiskRadar(now);
    const days = await RadarDay.find().lean();
    expect(days).toHaveLength(1);
    expect(days[0].signals).toContain('project_over_budget');
    expect(days[0].rows.map((r) => r.record)).toContain(`projects:project:${shop}`);
    await takeSnapshot(org, now);
    expect(await RadarDay.countDocuments()).toBe(1);
  });
});

describe('the weekly digest', () => {
  beforeEach(() => mongoose.connection.collection('corecompanysettings').insertOne({ taskflowOrganizationId: new mongoose.Types.ObjectId(org), timezone: 'UTC' }));
  /** The next Monday at 08:00 UTC. */
  const monday = () => {
    const d = midnight(0);
    d.setUTCDate(d.getUTCDate() + ((8 - d.getUTCDay()) % 7 || 7));
    return new Date(d.getTime() + 8 * 3_600_000);
  };
  // Tests run with email off. Switched on here only as a setting: sending itself is replaced above, so nothing goes out.
  const was = { isSendgridEnabled: env.isSendgridEnabled, sendgridApiKey: env.sendgridApiKey };
  beforeEach(() => void Object.assign(env, { isSendgridEnabled: true, sendgridApiKey: 'test' }));
  afterEach(() => void Object.assign(env, was));
  const mails = () => (sendCustomerEmail as jest.Mock).mock.calls as Array<[string, string, string]>;

  it('mails each reader the new red risks they may see, once, on its day', async () => {
    const at = monday();
    expect(await runRiskRadar(new Date(at.getTime() - 3 * 3_600_000))).toBe(0); // 05:00
    expect(await runRiskRadar(new Date(at.getTime() - 24 * 3_600_000))).toBe(0); // Sunday
    expect(await runRiskRadar(at)).toBe(3);
    await new Promise((r) => setTimeout(r, 300)); // mail goes out on its own
    const to = new Map(mails().map((m) => [m[0], m]));
    expect([...to.keys()].sort()).toEqual(['carl@co.test', 'hana@co.test', 'priya@co.test']);
    expect(to.get('carl@co.test')![2]).toMatch(/Northwind shop[\s\S]*120% used/);
    expect(to.get('hana@co.test')![2]).toContain('130% busy');
    expect(to.get('hana@co.test')![2]).not.toMatch(/Northwind|pay change/);
    expect(await Notification.countDocuments({ userId: id.carl, type: 'risk_digest' })).toBe(1);
    expect(await runRiskRadar(new Date(at.getTime() + 3_600_000))).toBe(0);
    expect(mails()).toHaveLength(3);
    // A week later nothing is new.
    await runRiskRadar(new Date(at.getTime() + 7 * 86_400_000));
    await new Promise((r) => setTimeout(r, 300));
    expect(mails().filter((m) => m[2].includes('120% used'))).toHaveLength(1);
  });

  it('can be turned off', async () => {
    await call('carl', 'PUT', '/radar/settings', { digestEnabled: false });
    expect(await runRiskRadar(monday())).toBe(0);
  });
});

describe('follow-ups', () => {
  const ask = (who: string, assigneeId: string, more: Record<string, unknown> = {}) => call(who, 'POST', '/radar/follow-ups', { ring: 'people', type: 'employee', id: employee.devi, assigneeId, note: 'Move some work', ...more });

  it('goes to someone who may see the risk, tells them, and the asker hears when it is done', async () => {
    const due = midnight(2).toISOString().slice(0, 10);
    const made = await ask('carl', id.priya, { dueDate: due });
    expect(made.status).toBe(201);
    expect((await Notification.findOne({ userId: id.priya }).lean())).toMatchObject({ title: 'carl asked you to follow up on devi', body: `Move some work Due ${due}.` });
    expect(find((await radar('carl')).risks, 'people', employee.devi)!.followUps).toBe(1);
    const mine = (await call('priya', 'GET', '/radar/follow-ups')).body.data;
    expect(mine).toEqual([expect.objectContaining({ title: 'devi', canClose: true, dueDate: due, risk: expect.objectContaining({ level: expect.any(String) }) })]);
    // The reasons are the reader's own, so pay stays hidden.
    expect(JSON.stringify(mine)).not.toMatch(/pay change/i);
    expect((await call('hana', 'POST', `/radar/follow-ups/${made.body.data.id}/done`, {})).status).toBe(404);
    expect((await call('priya', 'POST', `/radar/follow-ups/${made.body.data.id}/done`, { outcome: 'Moved 20 hours' })).body.data).toMatchObject({ status: 'done', outcome: 'Moved 20 hours', canClose: false });
    expect((await call('priya', 'POST', `/radar/follow-ups/${made.body.data.id}/done`, {})).status).toBe(409);
    expect((await Notification.findOne({ userId: id.carl }).lean())).toMatchObject({ title: 'priya finished a risk follow-up', body: 'Moved 20 hours' });
  });

  it('refuses people who could not open the risk, the person themselves, and risks the asker cannot see', async () => {
    for (const who of ['sara', 'devi', 'omar']) expect((await ask('carl', id[who])).status).toBe(400);
    expect((await ask('carl', 'nobody')).status).toBe(400);
    expect((await ask('carl', id.priya, { dueDate: '2020-01-01' })).status).toBe(400);
    expect((await ask('carl', id.priya, { dueDate: 'soon' })).status).toBe(400);
    expect((await ask('sara', id.priya)).status).toBe(404);
    expect((await ask('carl', id.priya, { type: 'nope' })).status).toBe(404);
  });

  it('works without the radar permission, hides the record once access is gone, and reminds once when due', async () => {
    expect((await ask('carl', id.priya, { dueDate: midnight(1).toISOString().slice(0, 10) })).status).toBe(201);
    await Role.updateOne({ name: 'priya' }, { $set: { permissions: [] } });
    expect((await call('priya', 'GET', '/radar')).status).toBe(403);
    expect((await call('priya', 'GET', '/radar/follow-ups')).body.data[0].title).toBe('devi');
    await HrmsEmployee.updateOne({ _id: employee.devi }, { $set: { managerId: null } });
    expect((await call('priya', 'GET', '/radar/follow-ups')).body.data[0]).toMatchObject({ title: null, link: null, risk: null });
    const later = day(2);
    await call('carl', 'PUT', '/radar/settings', { digestEnabled: false });
    expect(await runRiskRadar(later)).toBe(1);
    expect(await runRiskRadar(later)).toBe(0);
  });
});
