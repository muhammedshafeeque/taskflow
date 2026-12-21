/**
 * AUT-105: automations across modules. Everything is real: events raised by the modules, the REST API the actions
 * call as the service account, approvals, history. Names follow the office script.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import http, { type Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { errorHandler } from '../../middleware/errorHandler';
import { apiRoutes } from '../../routes';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { automationToken } from '../../utils/automationContext';
import { createToken } from '../apiTokens/apiToken.service';
import { ApprovalRequest } from '../approvals/approval.models';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { User } from '../auth/user.model';
import { BillingInvoice } from '../billing/models/billingInvoice.model';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { CrmActivity } from '../crm/models/crmActivity.model';
import { CrmHandover } from '../crm/models/crmHandover.model';
import { ensureDefaultPipeline } from '../crm/pipelines/pipelines.service';
import { CustomerOrg } from '../customer-portal/customer-org/customerOrg.model';
import { CrmQuote } from '../crm/models/crmQuote.model';
import { CrmWebhook } from '../crm/models/crmWebhook.model';
import { HrmsEmployee } from '../hrms/models/hrmsEmployee.model';
import { HrmsTraining, HrmsTrainingAssignee } from '../hrms/models/hrmsTraining.model';
import { Issue } from '../issues/issue.model';
import { MonitorProject } from '../monitor/monitor.models';
import { Notification } from '../notifications/notification.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { Project } from '../projects/project.model';
import { ProjectInvitation } from '../projects/projectInvitation.model';
import { ResourceDemand } from '../resources/models/resourceDemand.model';
import { ResourceTeam } from '../resources/models/resourceTeam.model';
import { Role } from '../roles/role.model';
import { ServiceSettings } from '../service-desk/desk.service';
import { ServiceTicket } from '../service-desk/models/serviceTicket.model';
import { markOverdueInvoices } from '../reminders/reminders.service';
import { MAX_FAILURES, processDueRuns, scanEvents } from './automations.engine';
import { Automation, AutomationClaim, AutomationEvent, AutomationRun, AutomationUsage } from './automations.models';

jest.mock('../../services/email.service', () => ({ ...jest.requireActual('../../services/email.service'), sendCustomerEmail: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

const T = TASK_FLOW_PERMISSIONS.TASKFLOW;
const P = TASK_FLOW_PERMISSIONS.PROJECT.PROJECT;
const BOT = [
  T.CRM.DEAL.READ, T.CRM.DEAL.LIST, T.CRM.DEAL.UPDATE, T.CRM.SCOPE.ALL, T.CRM.ACTIVITY.CREATE, T.CRM.ACCOUNT.UPDATE, T.CRM.ACCOUNT.READ, T.BILLING.INVOICE.LIST, T.RESOURCES.FORECAST.MANAGE, T.RESOURCES.ALLOCATION.READ,
  T.SERVICE.TICKET.READ, T.SERVICE.TICKET.UPDATE, T.MONITOR.PROJECT.READ, T.HR.EMPLOYEE.READ, T.HR.EMPLOYEE.UPDATE, T.HR.SCOPE.ALL, T.HR.TRAINING.MANAGE, T.PROJECT.LIST_ALL, P.CREATE, P.READ, P.UPDATE, P.DELETE,
];
const ROLES: Record<string, string[]> = {
  omar: [...BOT, T.AUTOMATION.MANAGE, T.AUTOMATION.READ, T.CRM.DEAL.CREATE], // sets automations up
  sam: [T.AUTOMATION.MANAGE, T.AUTOMATION.READ, T.CRM.DEAL.READ], // may manage automations, but little else
  vera: [T.AUTOMATION.READ], // only looks
  nina: [], // delivery head
  omkar: [], // account owner, on call
};

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let org: string;
let bot: string;
let account: string;
let customer: string;
const id: Record<string, string> = {};
const token: Record<string, string> = {};

async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token[who] ?? who}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}
async function until<V>(get: () => Promise<V | null | undefined | false>, what: string): Promise<V> {
  for (let i = 0; i < 240; i++) {
    const v = await get();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Never happened: ${what}`);
}
const settle = () => new Promise((r) => setTimeout(r, 400));
const finished = (automationId: string) => until(async () => AutomationRun.findOne({ automationId, status: { $in: ['done', 'failed', 'skipped'] } }).sort({ _id: -1 }).lean(), 'the run finishes');
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000);

async function make(input: Record<string, unknown>, who = 'omar') {
  const res = await call(who, 'POST', '/automations', { name: 'A', match: 'all', conditions: [], identityId: bot, enabled: true, ...input });
  if (res.status !== 201) throw new Error(`${res.status} ${res.body.message}`);
  return String(res.body.data._id);
}
async function recipe(key: string, params: Array<Record<string, unknown>>) {
  const { recipes } = (await call('omar', 'GET', '/automations/catalog')).body.data;
  const r = recipes.find((x: { key: string }) => x.key === key);
  return make({ ...r, actions: r.actions.map((a: { type: string; params: object }, i: number) => ({ type: a.type, params: { ...a.params, ...params[i] } })) });
}
async function deal(title = 'Website') {
  const pipeline = await ensureDefaultPipeline(org);
  const res = await call('omar', 'POST', '/crm/deals', { title, value: 5000, currency: 'USD', customerOrgId: customer, pipelineId: pipeline._id, stageId: pipeline.stages[0]._id, ownerId: id.omar });
  if (res.status !== 201) throw new Error(res.body.message);
  return String(res.body.data._id);
}
const win = (dealId: string) => call('omar', 'PATCH', `/crm/deals/${dealId}`, { status: 'won', winReason: 'Good fit' });
const told = (who: string) => Notification.find({ userId: id[who] }).sort({ _id: -1 }).lean() as unknown as Promise<Array<{ title: string; body?: string }>>;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/api', apiRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.MCP_LOOPBACK_URL = `${base}/api`;
});
afterAll(async () => {
  await settle();
  await flushAuditLogs();
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  await settle();
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  await Promise.all([AutomationClaim.syncIndexes(), AutomationUsage.syncIndexes()]);
  org = String((await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() }))._id);
  for (const [name, permissions] of Object.entries(ROLES)) {
    const role = await Role.create({ name, permissions });
    const u = await User.create({ email: `${name}@co.test`, name, password: 'Passw0rd!x', mustChangePassword: false, roleId: role._id });
    id[name] = String(u._id);
    await OrganizationMember.create({ organization: org, user: u._id, role: 'org_member', status: 'active' });
    token[name] = (await createToken(id[name], org, { name: 't' })).token;
  }
  const role = await Role.create({ name: 'Automation worker', permissions: BOT });
  const made = await call('omar', 'POST', '/automations/identities', { name: 'Office robot', roleId: role._id });
  expect(made.status).toBe(201);
  bot = made.body.data._id;
  customer = String((await CustomerOrg.create({ taskflowOrganizationId: org, name: 'Acme', slug: 'acme', contactEmail: 'c@acme.test', createdBy: id.omar } as never) as unknown as { _id: unknown })._id);
  account = String((await CrmAccount.create({ taskflowOrganizationId: org, name: 'Acme', ownerId: id.omkar, customerOrgId: customer }))._id);
});

describe('the four examples', () => {
  it('a won deal starts the handover, tells the delivery head and asks for the hours on the quotation', async () => {
    const a = await recipe('deal_won', [{ pm: `user:${id.nina}` }, { people: [`user:${id.nina}`] }, {}]);
    const d = await deal();
    await CrmQuote.create({ taskflowOrganizationId: org, dealId: d, accountId: account, title: 'Q1', status: 'accepted', createdBy: id.omar, currency: 'USD', total: 5000, subtotal: 5000, lineItems: [{ description: 'Build', quantity: 80, unitPrice: 50, billingType: 'hourly' }, { description: 'Licence', quantity: 1, unitPrice: 1000, billingType: 'fixed' }] });
    expect((await win(d)).status).toBe(200);
    const run = await finished(a);
    expect(run.steps.map((s) => [s.status, s.message])).toEqual([['done', 'Handover started, to nina'], ['done', 'Notified nina'], ['done', 'Asked for 80 hours']]);
    expect(String((await CrmHandover.findOne({ dealId: d }).lean())!.pmUserId)).toBe(id.nina);
    expect((await ResourceDemand.findOne().lean())).toMatchObject({ title: 'Team for Website', hoursNeeded: 80, createdBy: expect.anything() });
    expect((await told('nina')).map((n) => n.body)).toContain('Acme, USD 5000, 80 hours on the quotation. Sold by omar.');
  });

  it('a ticket close to its SLA is escalated, the person on call is told and the customer hears from us, once', async () => {
    await ServiceSettings.create({ taskflowOrganizationId: org, escalation: { levels: [{ key: 'l1', name: 'L1' }, { key: 'l2', name: 'L2' }] } });
    const monitor = await MonitorProject.create({ taskflowOrganizationId: org, name: 'Prod', key: 'PROD', onCall: { enabled: true, userIds: [id.omkar], rotationDays: 7, startsAt: day(-1) } });
    const a = await recipe('sla_at_risk', [{ level: 'l2' }, { people: [`oncall:${monitor._id}`] }, {}]);
    const soon = await ServiceTicket.create({ taskflowOrganizationId: org, subject: 'Site down', accountId: account, supportLevel: 'l1', resolutionDueAt: new Date(Date.now() + 30 * 60_000), firstResponseDueAt: new Date(Date.now() + 90 * 60_000) });
    await ServiceTicket.create({ taskflowOrganizationId: org, subject: 'Later', supportLevel: 'l1', resolutionDueAt: new Date(Date.now() + 5 * 3_600_000) });
    expect(await scanEvents()).toBe(1);
    const run = await finished(a);
    expect(run.steps.map((s) => s.status)).toEqual(['done', 'done', 'done']);
    expect(run.checks).toEqual([expect.objectContaining({ ok: true, text: 'Minutes left (below 0: breached) is at most 60' }), expect.objectContaining({ ok: true })]);
    const t = (await ServiceTicket.findById(soon._id).lean())!;
    expect(t.supportLevel).toBe('l2');
    expect(t.comments.map((c) => [c.authorName, c.internal])).toEqual([['Office robot', true], ['Office robot', false]]);
    // The automation's message is not our first answer to the customer.
    expect(t.firstRespondedAt).toBeUndefined();
    expect((await told('omkar'))[0].title).toBe('SLA at risk: Site down');
    expect(await scanEvents()).toBe(0);
  });

  it("a new hire's first day asks for the account, assigns the training, and invites to the team's projects once they have an account", async () => {
    const training = await HrmsTraining.create({ taskflowOrganizationId: org, title: 'Security basics', active: true, createdBy: id.omar, employeeIds: [new mongoose.Types.ObjectId()] });
    const a = await recipe('first_day', [{}, {}, { training: String(training._id) }]);
    const e = await HrmsEmployee.create({ taskflowOrganizationId: org, employeeCode: 'E1', name: 'Ravi', email: 'ravi@co.test', joinedDate: new Date() });
    await HrmsEmployee.create({ taskflowOrganizationId: org, employeeCode: 'E2', name: 'Next month', joinedDate: day(30) });
    expect(await scanEvents()).toBe(1);
    const waiting = await until(() => AutomationRun.findOne({ automationId: a, status: 'waiting' }).lean(), 'it waits');
    expect(waiting.steps.map((s) => [s.status, s.message])).toEqual([['done', 'Asked for an account'], ['waiting', 'Waiting until they have an account'], ['done', 'Assigned Security basics']]);
    expect((await HrmsEmployee.findById(e._id).lean())!.accountRequest!.status).toBe('pending');
    expect(await HrmsTrainingAssignee.countDocuments({ trainingId: training._id, employeeId: e._id })).toBe(1);

    const project = await call('omar', 'POST', '/projects', { name: 'Shop', key: 'SHOP', lead: id.nina });
    expect(project.status).toBe(201);
    const ravi = await User.create({ email: 'ravi@co.test', name: 'Ravi', password: 'Passw0rd!x', mustChangePassword: false });
    await OrganizationMember.create({ organization: org, user: ravi._id, role: 'org_member', status: 'active' });
    await HrmsEmployee.updateOne({ _id: e._id }, { $set: { userId: ravi._id } });
    await ResourceTeam.create({ taskflowOrganizationId: org, name: 'Web', memberIds: [ravi._id], projectIds: [project.body.data._id], createdBy: id.omar });
    await AutomationRun.updateOne({ _id: waiting._id }, { $set: { nextAt: new Date() } });
    await processDueRuns();
    expect((await finished(a)).steps[1]).toMatchObject({ status: 'done', message: 'Invited to Shop' });
    expect(await ProjectInvitation.countDocuments({ user: ravi._id })).toBe(1);
    expect(await scanEvents()).toBe(0);
  });

  it('an invoice 15 days overdue gives the account owner a task and pauses new work, until it is allowed again', async () => {
    const invoice = (number: string, dueDate: Date) => BillingInvoice.create({ taskflowOrganizationId: org, accountId: account, number, status: 'sent', currency: 'USD', total: 900, issueDate: day(-40), dueDate, lineItems: [] });
    await invoice('OLD', day(-30));
    const a = await recipe('invoice_late', [{}, {}]);
    // Already late when it was turned on: left alone.
    expect(await scanEvents()).toBe(0);
    await invoice('INV-1', day(-16));
    await invoice('INV-2', day(-3));
    expect(await scanEvents()).toBe(1);
    expect((await finished(a)).steps.map((s) => s.status)).toEqual(['done', 'done']);
    const task = (await CrmActivity.findOne().lean())!;
    expect(task).toMatchObject({ type: 'task', subject: 'Chase INV-1: USD 900 is 16 days overdue', relatedType: 'account' });
    expect(String(task.assigneeId)).toBe(id.omkar);

    const body = { name: 'New', key: 'NEW', lead: id.nina, crmAccountId: account };
    const refused = await call('omar', 'POST', '/projects', body);
    expect([refused.status, refused.body.message]).toEqual([409, expect.stringContaining('New work for Acme is paused: Invoice INV-1')]);
    expect((await call('omar', 'POST', `/crm/accounts/${account}/resume-work`)).status).toBe(200);
    expect((await call('omar', 'POST', '/projects', body)).status).toBe(201);
  });
});

describe('permissions', () => {
  it('an account with few rights is refused, and the history says so', async () => {
    const weak = await Role.create({ name: 'Weak', permissions: [T.CRM.DEAL.READ, T.CRM.SCOPE.ALL] });
    const made = await call('omar', 'POST', '/automations/identities', { name: 'Weak robot', roleId: weak._id });
    const demand = { type: 'create_demand', params: { title: 'T', hours: '10', lastsDays: 5 } };
    const refused = await call('omar', 'POST', '/automations', { name: 'x', event: 'deal.won', identityId: made.body.data._id, enabled: true, actions: [demand] });
    expect([refused.status, refused.body.message]).toEqual([400, expect.stringContaining(T.RESOURCES.FORECAST.MANAGE)]);
    // Its role is cut down afterwards: the API refuses at the time.
    const a = await make({ event: 'deal.won', actions: [demand] });
    await Role.updateOne({ name: 'Automation worker' }, { $pull: { permissions: T.RESOURCES.FORECAST.MANAGE } });
    await win(await deal());
    const run = await finished(a);
    expect(run.status).toBe('failed');
    expect(run.steps[0].message).toMatch(/^Office robot may not do this/);
    expect(await ResourceDemand.countDocuments()).toBe(0);
    // The owner is told just after the run is written down.
    await until(async () => (await told('omar')).some((n) => n.title === 'Automation failed: A'), 'the owner is told');
  });

  it('nobody can use or create an account that may do more than they may', async () => {
    const notify = [{ type: 'notify', params: { people: [`user:${id.sam}`], title: '{{title}}' } }];
    const own = await make({ event: 'deal.won', actions: notify, enabled: false });
    for (const [method, path, body] of [
      ['POST', '/automations', { name: 'x', event: 'deal.won', identityId: bot, actions: notify }],
      ['PUT', `/automations/${own}`, { name: 'x', event: 'deal.won', identityId: bot, actions: notify }],
      ['POST', `/automations/${own}/enabled`, { enabled: true }],
      ['POST', '/automations/test', { name: 'x', event: 'deal.won', identityId: bot, actions: notify, eventId: String(new mongoose.Types.ObjectId()) }],
      ['PUT', `/automations/identities/${bot}`, { name: 'x', roleId: String((await Role.findOne({ name: 'vera' }))!._id) }],
      ['POST', '/automations/identities', { name: 'x', roleId: String((await Role.findOne({ name: 'Automation worker' }))!._id) }],
    ] as const) expect([path, (await call('sam', method, path, body)).status]).toEqual([path, 403]);
    // Stopping one is always possible for someone who manages automations, and only for them.
    await call('omar', 'POST', `/automations/${own}/enabled`, { enabled: true });
    expect((await call('vera', 'POST', `/automations/${own}/enabled`, { enabled: false })).status).toBe(403);
    expect((await call('sam', 'POST', `/automations/${own}/enabled`, { enabled: false })).status).toBe(200);
    expect((await call('nina', 'GET', '/automations')).status).toBe(403);
  });

  it('the history hides records from people who may not see them, and secrets from everyone', async () => {
    const a = await make({ event: 'deal.won', actions: [{ type: 'webhook', params: { url: 'https://hooks.example.com/abc', text: 'x', secret: 's3cret' } }, { type: 'notify', params: { people: [`user:${id.nina}`], title: 'Won' } }] });
    jest.spyOn(global, 'fetch');
    const seen = async (who: string) => (await call(who, 'GET', `/automations/${a}`)).body.data.actions[0].params;
    expect(await seen('omar')).toMatchObject({ url: 'https://hooks.example.com/abc', secret: '••••••••' });
    expect((await seen('vera')).url).toBe('••••••••');
    // Saving with the hidden value keeps the real one.
    const now = (await call('omar', 'GET', `/automations/${a}`)).body.data;
    expect((await call('omar', 'PUT', `/automations/${a}`, now)).status).toBe(200);
    expect((await Automation.findById(a).lean())!.actions[0].params.secret).toBe('s3cret');
    jest.restoreAllMocks();
    await AutomationRun.create({ taskflowOrganizationId: org, automationId: a, name: 'A', event: 'deal.won', title: 'Secret deal', facts: {}, status: 'done', chain: [a], steps: [{ id: '1', type: 'notify', label: 'Notify people', status: 'done', message: 'Notified nina', params: {}, attempts: 1 }], expiresAt: day(1) });
    const run = async (who: string) => (await call(who, 'GET', '/automations/runs')).body.data.runs[0];
    expect(await run('omar')).toMatchObject({ title: 'Secret deal', hidden: false });
    expect(await run('vera')).toMatchObject({ title: null, hidden: true, steps: [{ status: 'done' }] });
    expect(JSON.stringify(await run('vera'))).not.toContain('Secret deal');
    expect((await call('sam', 'GET', '/automations/events?event=employee.joined')).status).toBe(403);
  });

  it('the service account cannot sign in, and its token stops with the account', async () => {
    const t = automationToken({ sub: bot, activeOrganizationId: org, runId: 'r', chain: [] });
    expect((await call(t, 'GET', '/crm/deals')).status).toBe(200);
    expect((await call(t, 'GET', '/automations')).status).toBe(403);
    expect((await call('omar', 'GET', '/core/people')).body.data?.map?.((p: { name: string }) => p.name) ?? []).not.toContain('Office robot');
    await User.updateOne({ _id: bot }, { $set: { enabled: false } });
    expect((await call(t, 'GET', '/crm/deals')).status).toBe(401);
    // A person can't be given such a token.
    expect((await call(automationToken({ sub: id.omar, activeOrganizationId: org, runId: 'r', chain: [] }), 'GET', '/crm/deals')).status).toBe(401);
  });

  it('can be limited to one project by its designation there', async () => {
    const projects: string[] = [];
    for (const key of ['AAA', 'BBB']) projects.push(String((await call('omar', 'POST', '/projects', { name: key, key, lead: id.nina })).body.data._id));
    const role = await Role.create({ name: 'Sees projects', permissions: [T.PROJECT.LIST_ALL] });
    const { designations } = (await call('omar', 'GET', '/automations/options')).body.data;
    const lead = designations.find((d: { projectId: string; label: string }) => d.projectId === projects[0] && /lead/i.test(d.label));
    const made = await call('omar', 'POST', '/automations/identities', { name: 'One project', roleId: role._id, projects: [{ projectId: projects[0], designationId: lead.value }] });
    expect(made.status).toBe(201);
    const a = await make({ event: 'project.created', identityId: made.body.data._id, actions: projects.map((project) => ({ type: 'create_issue', params: { project, title: 'Set up {{projectName}}' } })) });
    await call('omar', 'POST', '/projects', { name: 'Third', key: 'CCC', lead: id.nina });
    const run = await finished(a);
    expect(run.steps.map((s) => s.status)).toEqual(['done', 'failed']);
    expect((await Issue.find().lean()).map((i) => i.title)).toEqual(['Set up Third']);
  });
});

describe('guards', () => {
  it('never sets itself off again, and two that set each other off stop', async () => {
    const project = String((await call('omar', 'POST', '/projects', { name: 'Ops', key: 'OPS', lead: id.nina })).body.data._id);
    const add = (title: string) => [{ type: 'create_issue', params: { project, title } }];
    const one = await make({ name: 'One', event: 'issue.created', actions: add('from one') });
    const two = await make({ name: 'Two', event: 'issue.created', actions: add('from two') });
    await call('omar', 'POST', '/issues', { project, title: 'Start' });
    await until(async () => (await AutomationRun.countDocuments({ status: { $in: ['done', 'skipped'] } })) >= 8, 'the chain ends');
    await settle();
    // Start -> one, two. "from one" -> two. "from two" -> one. Then both are in the chain.
    expect((await Issue.find().lean()).map((i) => i.title).sort()).toEqual(['Start', 'from one', 'from one', 'from two', 'from two']);
    for (const a of [one, two]) expect((await AutomationRun.findOne({ automationId: a, status: 'skipped' }).lean())!.reason).toMatch(/loop/);
  });

  it('holds runs back over the hourly limit and tells the owner once', async () => {
    expect((await call('omar', 'PUT', '/automations/settings', { maxRunsPerAutomationPerHour: 2 })).status).toBe(200);
    const a = await make({ event: 'project.created', actions: [{ type: 'notify', params: { people: [`user:${id.nina}`], title: 'New: {{projectName}}' } }] });
    for (const key of ['AA', 'BB', 'CC', 'DD']) await call('omar', 'POST', '/projects', { name: key, key, lead: id.nina });
    await until(async () => (await AutomationRun.countDocuments({ automationId: a, status: 'done' })) === 2, 'two runs');
    await settle();
    expect(await AutomationRun.countDocuments({ automationId: a })).toBe(2);
    expect((await call('omar', 'GET', '/automations')).body.data[0].heldThisHour).toBe(2);
    expect((await told('omar')).filter((n) => n.title.startsWith('Automation held back'))).toHaveLength(1);
  });

  it('turns itself off after failing again and again, and can be fixed and run again', async () => {
    const a = await make({ event: 'deal.won', actions: [{ type: 'create_demand', params: { title: 'T', hours: '{{quoteHours}}', lastsDays: 5 } }] });
    await Automation.updateOne({ _id: a }, { $set: { failStreak: MAX_FAILURES - 1 } });
    await win(await deal());
    const run = await finished(a);
    expect(run.steps[0].message).toContain('There are no hours to ask for');
    const off = await until(() => Automation.findOne({ _id: a, enabled: false }).lean(), 'it is turned off');
    expect(off.offReason).toContain(`${MAX_FAILURES} times in a row`);
    expect((await call('omar', 'POST', `/automations/runs/${run._id}/again`)).status).toBe(409);
    const now = (await call('omar', 'GET', `/automations/${a}`)).body.data;
    now.actions[0].params.hours = '12';
    expect((await call('omar', 'PUT', `/automations/${a}`, { ...now, enabled: true })).status).toBe(200);
    expect((await call('omar', 'POST', `/automations/runs/${run._id}/again`)).body.data).toMatchObject({ status: 'done' });
    expect((await ResourceDemand.findOne().lean())!.hoursNeeded).toBe(12);
  });

  it('tries again after a passing failure, and never repeats a step a restart cut short', async () => {
    const a = await make({ event: 'deal.won', actions: [{ type: 'notify', params: { people: [`user:${id.nina}`], title: 'Hi' } }] });
    const base_ = { taskflowOrganizationId: org, automationId: a, name: 'A', event: 'deal.won', title: 'D', facts: {}, chain: [a], status: 'running', nextAt: new Date(0), lockedUntil: new Date(0), expiresAt: day(1) };
    await AutomationRun.create({ ...base_, steps: [{ id: '1', type: 'notify', label: 'Notify', params: {}, status: 'running', attempts: 1 }] });
    await processDueRuns();
    expect((await finished(a)).steps[0].message).toContain('It may have been done');

    // The customer API is briefly unavailable.
    const down = http.createServer((_q, r) => { r.statusCode = 503; r.end('{"success":false,"message":"Busy"}'); }).listen(0);
    process.env.MCP_LOOPBACK_URL = `http://127.0.0.1:${(down.address() as AddressInfo).port}/api`;
    const p = await AutomationRun.create({ ...base_, facts: { accountId: account }, steps: [{ id: '2', type: 'pause_work', label: 'Pause', params: { reason: 'late' }, status: 'pending', attempts: 0 }] });
    await processDueRuns();
    const later = (await AutomationRun.findById(p._id).lean())!;
    expect(later).toMatchObject({ status: 'waiting', steps: [{ status: 'waiting', attempts: 1, message: expect.stringContaining('trying again') }] });
    expect(later.nextAt!.getTime()).toBeGreaterThan(Date.now());
    process.env.MCP_LOOPBACK_URL = `${base}/api`;
    down.close();
    await AutomationRun.updateOne({ _id: p._id }, { $set: { nextAt: new Date(), 'facts.accountId': account } });
    await processDueRuns();
    expect((await AutomationRun.findById(p._id).lean())!.steps[0].status).toBe('done');
  });

  it('once per record stays once, whatever happens to the record', async () => {
    const a = await make({ event: 'deal.won', oncePerRecord: true, actions: [{ type: 'notify', params: { people: [`user:${id.nina}`], title: 'Won' } }] });
    const d = await deal();
    await win(d);
    await finished(a);
    await call('omar', 'PATCH', `/crm/deals/${d}`, { status: 'open' });
    await win(d);
    await settle();
    expect(await AutomationRun.countDocuments({ automationId: a })).toBe(1);
  });
});

describe('approval, trying out, and what stays private', () => {
  const steps = () => [{ type: 'approval', params: { question: 'Chase {{title}}?' } }, { type: 'notify', params: { people: [`user:${id.omkar}`], title: 'Go' } }];
  async function chain() {
    const { savePolicy } = await import('../approvals/approvals.service');
    await savePolicy(org, 'automation', { enabled: true, steps: [{ name: 'Delivery head', kind: 'users', userIds: [id.nina] }] }, { userId: id.omar, permissions: [] });
  }

  it.each([['approve', 'done', 1], ['reject', 'skipped', 0]] as const)('waits for an approval: %s', async (decision, status, notified) => {
    await chain();
    const a = await make({ event: 'deal.won', actions: steps() });
    await win(await deal());
    const run = await until(() => AutomationRun.findOne({ automationId: a, status: 'waiting' }).lean(), 'it waits');
    expect(run.steps.map((s) => s.status)).toEqual(['waiting', 'pending']);
    const request = (await ApprovalRequest.findOne({ recordType: 'automation' }).lean())!;
    expect(request).toMatchObject({ title: 'A: Chase Website?', amount: 5000 });
    expect((await call('omar', 'POST', `/approvals/requests/${request._id}/decision`, { decision })).status).toBe(403);
    expect((await call('nina', 'POST', `/approvals/requests/${request._id}/decision`, { decision, note: 'ok' })).status).toBe(200);
    expect((await finished(a)).steps[1].status).toBe(status);
    expect((await told('omkar')).filter((n) => n.title === 'Go')).toHaveLength(notified);
  });

  it.each([['approve', 'done'], ['reject', 'skipped']] as const)('keeps an answer given while an earlier step is being tried again: %s', async (decision, status) => {
    await chain();
    const a = await make({ event: 'deal.won', actions: steps() });
    await win(await deal());
    const run = await until(() => AutomationRun.findOne({ automationId: a, status: 'waiting' }).lean(), 'it waits');
    const request = (await ApprovalRequest.findOne({ recordType: 'automation' }).lean())!;
    // A slow step in front of the approval, due for another try.
    let arrived = () => {};
    const reached = new Promise<void>((r) => (arrived = r));
    let answer = () => {};
    const slow = http.createServer((_q, r) => { answer = () => { r.setHeader('Content-Type', 'application/json'); r.end('{"success":true,"data":{}}'); }; arrived(); }).listen(0);
    process.env.MCP_LOOPBACK_URL = `http://127.0.0.1:${(slow.address() as AddressInfo).port}/api`;
    try {
      const pause = { id: 'p', type: 'pause_work', label: 'Pause', params: { reason: 'late' }, status: 'waiting', attempts: 1 };
      await AutomationRun.updateOne({ _id: run._id }, { $set: { steps: [pause, ...run.steps], nextAt: new Date(0) } });
      const busy = processDueRuns();
      await reached;
      expect((await call('nina', 'POST', `/approvals/requests/${request._id}/decision`, { decision, note: 'ok' })).status).toBe(200);
      answer();
      await busy;
    } finally {
      process.env.MCP_LOOPBACK_URL = `${base}/api`;
      slow.close();
    }
    expect((await finished(a)).steps.map((s) => s.status)).toEqual(['done', status, status]);
  });

  it('does nothing after an approval that could not be asked for', async () => {
    const a = await make({ event: 'deal.won', actions: steps() });
    await win(await deal());
    const run = await finished(a);
    expect(run).toMatchObject({ status: 'failed', steps: [{ status: 'failed' }, { status: 'skipped' }] });
    expect(await told('omkar')).toHaveLength(0);
  });

  it('a test shows what would happen and changes nothing', async () => {
    const d = await deal();
    await win(d);
    await until(() => AutomationEvent.findOne({ event: 'deal.won' }).lean(), 'the event is kept');
    const past = (await call('omar', 'GET', '/automations/events?event=deal.won')).body.data;
    expect(past[0].title).toBe('Website');
    const before = await Notification.countDocuments();
    const draft = { name: 'Draft', event: 'deal.won', identityId: bot, conditions: [{ field: 'value', op: 'gte', value: 9000 }], actions: [{ type: 'notify', params: { people: [`user:${id.nina}`], title: 'Won {{title}}' } }, { type: 'assign_training', params: {} }] };
    expect((await call('omar', 'POST', '/automations/test', { ...draft, eventId: past[0].id })).status).toBe(400); // a training needs an employee
    draft.actions[1] = { type: 'create_demand', params: { title: 'T', hours: '{{quoteHours}}' } as never };
    for (const { id: eventId } of [past[0], past[past.length - 1]]) {
      const { data } = (await call('omar', 'POST', '/automations/test', { ...draft, eventId })).body;
      expect(data).toMatchObject({ title: 'Website', matched: false, checks: [{ text: 'Value is at least 9000', ok: false, actual: '5000' }], problems: [] });
      expect(data.steps[0]).toMatchObject({ text: 'Notify: "Won Website". To: nina', problems: [] });
      expect(data.steps[1].problems).toEqual(['"For (days)" is empty']);
    }
    expect(await Notification.countDocuments()).toBe(before);
    expect(await AutomationRun.countDocuments()).toBe(0);
  });

  it('a test warns that a ticket cannot be escalated before support levels are set up', async () => {
    const t = await ServiceTicket.create({ taskflowOrganizationId: org, subject: 'Slow', accountId: account });
    const draft = { name: 'D', event: 'ticket.created', identityId: bot, eventId: `record:${t._id}`, actions: [{ type: 'escalate_ticket', params: { level: '', reason: 'Late' } }] };
    const problems = async () => (await call('omar', 'POST', '/automations/test', draft)).body.data.steps[0].problems;
    expect(await problems()).toEqual([expect.stringContaining('Support levels are not set up')]);
    await ServiceSettings.create({ taskflowOrganizationId: org, escalation: { levels: [{ key: 'l1', name: 'L1' }, { key: 'l2', name: 'L2' }] } });
    expect(await problems()).toEqual([]);
  });

  it('shows why a run did not go ahead', async () => {
    const a = await make({ event: 'deal.won', conditions: [{ field: 'value', op: 'gte', value: 9000 }], actions: [{ type: 'notify', params: { people: [`user:${id.nina}`], title: 'x' } }] });
    await win(await deal());
    expect(await finished(a)).toMatchObject({ status: 'skipped', reason: 'The conditions were not met', checks: [{ text: 'Value is at least 9000', ok: false, actual: '5000' }] });
  });

  it('HR events never reach CRM webhooks; the new events do', async () => {
    const got: string[] = [];
    const real = global.fetch;
    const spy = jest.spyOn(global, 'fetch').mockImplementation((url, init) => {
      if (!String(url).startsWith('https://hooks.example.com')) return real(url as never, init);
      got.push(JSON.parse(String(init!.body)).event);
      return Promise.resolve(new Response('{}'));
    });
    try {
      await CrmWebhook.create({ taskflowOrganizationId: org, name: 'w', url: 'https://hooks.example.com/x', events: ['project.created', 'leave.approved', 'employee.joined', 'invoice.overdue'], secret: 's', enabled: true });
      const { raiseForAutomations } = await import('../webhooks/workspaceEvents');
      raiseForAutomations(org, 'leave.approved', { leaveId: String(new mongoose.Types.ObjectId()) });
      await HrmsEmployee.create({ taskflowOrganizationId: org, employeeCode: 'E1', name: 'Ravi', joinedDate: new Date() });
      await scanEvents();
      await BillingInvoice.create({ taskflowOrganizationId: org, accountId: account, number: 'I', status: 'sent', currency: 'USD', total: 9, issueDate: day(-9), dueDate: day(-2), lineItems: [] });
      await markOverdueInvoices();
      await markOverdueInvoices();
      await call('omar', 'POST', '/projects', { name: 'P', key: 'PP', lead: id.nina });
      await until(async () => got.length >= 2, 'webhooks are called');
      await settle();
      expect(got.sort()).toEqual(['invoice.overdue', 'project.created']);
    } finally {
      spy.mockRestore();
    }
  });
});

