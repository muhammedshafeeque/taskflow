/**
 * AUT-104: Ask Atrium. The AI is scripted, everything else is real: the tools, the REST API they call as the
 * person asking, the check on the answer, confirming, history, limits. Roles follow Part 2 of the office script.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../../../config/env';
import { errorHandler } from '../../../middleware/errorHandler';
import { apiRoutes } from '../../../routes';
import { TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';
import { AccountExpense } from '../../accounts/models/accountExpense.model';
import { createToken } from '../../apiTokens/apiToken.service';
import { AuditLog } from '../../auditLogs/auditLog.model';
import { flushAuditLogs } from '../../auditLogs/logAudit';
import { User } from '../../auth/user.model';
import { BillingInvoice } from '../../billing/models/billingInvoice.model';
import { CrmAccount } from '../../crm/models/crmAccount.model';
import { CrmDeal } from '../../crm/models/crmDeal.model';
import { HrmsEmployee } from '../../hrms/models/hrmsEmployee.model';
import { Issue } from '../../issues/issue.model';
import { Organization } from '../../organizations/organization.model';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { Project } from '../../projects/project.model';
import { ProjectMember } from '../../projects/projectMember.model';
import { Role } from '../../roles/role.model';
import { ResourceProfile } from '../../resources/models/resourceProfile.model';
import { AskQuestion, AskSettings, AskUsage } from './ask.models';
import { startChat, type Chat, type ToolCall, type ToolOutput } from './ask.provider';

jest.mock('./ask.provider', () => ({ ...jest.requireActual('./ask.provider'), startChat: jest.fn() }));
jest.setTimeout(180_000);

const T = TASK_FLOW_PERMISSIONS.TASKFLOW;
const ROLES: Record<string, string[]> = {
  ceo: [T.AI.USE, T.PLATFORM.PROFITABILITY.READ, T.AI.MANAGE, T.CRM.DEAL.LIST, T.CRM.DEAL.READ, T.CRM.ACCOUNT.LIST, T.CRM.ACCOUNT.READ, T.CRM.SCOPE.ALL, T.PROJECT.LIST_ALL, T.RESOURCES.ENGAGEMENT.READ, T.RESOURCES.BENCH.READ, T.BILLING.INVOICE.LIST],
  hr: [T.AI.USE, T.HR.EMPLOYEE.LIST, T.HR.EMPLOYEE.READ, T.HR.SCOPE.ALL],
  salesJunior: [T.AI.USE, T.CRM.LEAD.LIST, T.CRM.DEAL.LIST, T.CRM.DEAL.READ],
  devJunior: [T.AI.USE],
};

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let org: string;
const id: Record<string, string> = {};
const token: Record<string, string> = {};

async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token[who]}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}

/** What the AI does on each turn, given the tool results so far; text means it answers without a tool. */
type Step = (results: Array<ToolOutput & { data: any }>) => Array<[string, unknown]> | string;
let told: string[] = [];
let outputs: Array<ToolOutput & { data: any }> = [];
function script(...steps: Step[]) {
  told = [];
  outputs = [];
  (startChat as jest.Mock).mockImplementation((_cfg, _system, _tools, user: string): Chat => {
    told.push(user);
    let n = 0;
    return {
      async next() {
        const out = steps[Math.min(n, steps.length - 1)](outputs);
        n += 1;
        const calls: ToolCall[] = typeof out === 'string' ? [] : out.map(([name, input], i) => ({ id: `t${n}_${i}`, name, input }));
        return { text: typeof out === 'string' ? out : '', calls, stop: calls.length ? 'tools' : 'end', model: 'claude-opus-5-5', usage: { input: 100_000, output: 5_000, cacheRead: 0, cacheWrite: 0 } };
      },
      addResults(results, note) {
        for (const r of results) {
          let data: unknown = null;
          try { data = JSON.parse(r.text.replace(/^\[S\d+\]\n/, '')); } catch { /* text */ }
          outputs.push({ ...r, data });
        }
        if (note) told.push(note);
      },
      addUser: (text) => void told.push(text),
    };
  });
}

async function finished(who: string, qid: string) {
  for (let i = 0; i < 200; i++) {
    const { body } = await call(who, 'GET', `/ai/ask/${qid}`);
    if (body.data.status !== 'running') return body.data;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('still running');
}
async function askAs(who: string, question: string, extra = {}) {
  const res = await call(who, 'POST', '/ai/ask', { question, ...extra });
  expect(res.status).toBe(201);
  return finished(who, res.body.data.id);
}
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000);
const ymd = (d: Date) => d.toISOString().slice(0, 10);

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
  Object.assign(env, { isClaudeEnabled: true, claudeApiKey: 'test', claudeModel: 'claude-opus-5-5' });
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
  await AskUsage.syncIndexes();
  org = String((await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() }))._id);
  for (const [name, permissions] of Object.entries(ROLES)) {
    const role = await Role.create({ name, permissions });
    const u = await User.create({ email: `${name}@co.test`, name, password: 'Passw0rd!x', mustChangePassword: false, roleId: role._id });
    id[name] = String(u._id);
    await OrganizationMember.create({ organization: org, user: u._id, role: 'org_member', status: 'active' });
    token[name] = (await createToken(id[name], org, { name: 't' })).token;
  }
  const own = { taskflowOrganizationId: org };
  const account = await CrmAccount.create({ ...own, name: 'Northwind' });
  const [over, under] = await Project.create([
    { name: 'Shop', key: 'SHOP', lead: id.ceo, ...own },
    { name: 'Blog', key: 'BLOG', lead: id.ceo, ...own },
  ]);
  const deal = { ...own, pipelineId: new mongoose.Types.ObjectId(), stageId: new mongoose.Types.ObjectId(), currency: 'USD' };
  const [shopDeal, blogDeal] = await CrmDeal.create([
    { ...deal, title: 'Shop build', status: 'won', wonAt: new Date(), value: 1000, projectId: over._id, ownerId: id.ceo, accountId: account._id },
    { ...deal, title: 'Blog build', status: 'won', wonAt: new Date(), value: 5000, projectId: under._id, ownerId: id.salesJunior },
    { ...deal, title: 'Old win', status: 'won', wonAt: day(-400), value: 10, ownerId: id.ceo },
  ]);
  await AccountExpense.create([
    { ...own, projectId: over._id, reference: 'X1', amount: 1800, status: 'approved', expenseDate: day(-1), title: 'Contractor', description: 'Contractor', category: 'other' },
    { ...own, projectId: under._id, reference: 'X2', amount: 700, status: 'approved', expenseDate: day(-1), title: 'Hosting', description: 'Hosting', category: 'other' },
  ]);
  const invoice = await BillingInvoice.create({ ...own, accountId: account._id, number: 'INV-7', status: 'overdue', issueDate: day(-40), dueDate: day(-10), total: 900, currency: 'USD' });
  const [ends, later] = await HrmsEmployee.create([
    { ...own, name: 'Nia', employeeCode: 'E1', status: 'probation', joinedDate: day(-80), probationEndDate: day(3) },
    { ...own, name: 'Jo', employeeCode: 'E2', status: 'probation', joinedDate: day(-10), probationEndDate: day(90) },
  ]);
  await ResourceProfile.create({ ...own, userId: id.devJunior, department: 'Development', skills: ['React'] });
  Object.assign(id, { over: String(over._id), shopDeal: String(shopDeal._id), blogDeal: String(blogDeal._id), invoice: String(invoice._id), ends: String(ends._id), later: String(later._id) });
  await AskSettings.create({ ...own, enabled: true, monthlyLimitUsd: 50 });
});

describe('the questions from the ticket', () => {
  it('joins won deals with what their projects cost', async () => {
    script(
      () => [
        ['query_records', { path: '/crm/deals', where: [{ field: 'status', op: 'eq', value: 'won' }, { field: 'wonAt', op: 'gte', value: ymd(day(-85)) }], fields: ['_id', 'title', 'value', 'currency', 'projectId'] }],
        ['query_records', { path: '/insights/profitability', rowsAt: 'projects', fields: ['projectId', 'name', 'labourCost', 'otherCost'] }],
      ],
      ([deals, costs]) => {
        const rows = deals.data.rows.flatMap((d: any) => {
          const p = costs.data.rows.find((c: any) => c.projectId === d.projectId);
          return p && p.labourCost + p.otherCost > d.value ? [{ record: `deal:${d._id}`, cells: [d.title, d.value, p.otherCost] }] : [];
        });
        return [['give_answer', { answer: `[${rows.length} of ${deals.data.matched}](S1) won deals cost more than they are worth: [Shop build](deal:${rows[0].record.slice(5)}).`, columns: ['Deal', 'Value', 'Cost'], rows }]];
      }
    );
    const q = await askAs('ceo', 'Which deals we won this quarter have projects running over budget?');
    expect(q).toMatchObject({ status: 'done', hidden: false, steps: ['Deals', 'Management insights'] });
    expect(q.answer).toMatchObject({
      text: `[1 of 2](/crm/deals) won deals cost more than they are worth: [Shop build](/crm/deals/${id.shopDeal}).`,
      rows: [{ link: `/crm/deals/${id.shopDeal}`, cells: ['Shop build', '1000', '1800'] }],
      limited: null,
      unsourced: false,
    });
  });

  it('finds who is free with a skill, what is unpaid, and whose probation ends', async () => {
    script(
      () => [
        ['query_records', { path: '/resources/engagement', query: { from: ymd(day(1)), to: ymd(day(8)) }, rowsAt: 'people', where: [{ field: 'department', op: 'eq', value: 'development' }], fields: ['userId', 'name', 'summary.freeFrom'] }],
        ['query_records', { path: '/resources/skills', rowsAt: 'skills', where: [{ field: 'skill', op: 'contains', value: 'react' }] }],
        ['query_records', { path: '/billing/invoices', where: [{ field: 'accountId.name', op: 'contains', value: 'northwind' }, { field: 'status', op: 'ne', value: 'paid' }], sum: ['total'], groupBy: 'currency', fields: ['_id', 'number', 'dueDate'] }],
      ],
      ([people, skills, invoices]) => {
        expect(people.data.rows).toEqual([expect.objectContaining({ name: 'devJunior', 'summary.freeFrom': expect.any(String) })]);
        expect(skills.data.rows[0].people[0].userId).toBe(people.data.rows[0].userId);
        expect(invoices.data).toMatchObject({ matched: 1, groups: [{ value: 'USD', count: 1, sum: { total: 900 } }] });
        return [['give_answer', { answer: `devJunior is free. [INV-7](invoice:${invoices.data.rows[0]._id}) is unpaid.` }]];
      }
    );
    expect(await askAs('ceo', 'Who is free and why is it unpaid?')).toMatchObject({ status: 'done', answer: { text: `devJunior is free. [INV-7](/billing/invoices/${id.invoice}) is unpaid.` } });

    script(
      () => [['query_records', { path: '/hrms/probation', rowsAt: 'rows', where: [{ field: 'probationEndDate', op: 'lte', value: ymd(day(3)) }], fields: ['employeeId', 'name', 'probationEndDate'] }]],
      ([r]) => [['give_answer', { answer: `[${r.data.matched} person](S1)`, columns: ['Name'], rows: r.data.rows.map((x: any) => ({ record: `employee:${x.employeeId}`, cells: [x.name] })) }]]
    );
    expect((await askAs('hr', 'Show me everyone whose probation ends this month.')).answer.rows).toEqual([{ link: `/employees/${id.ends}`, cells: ['Nia'] }]);
  });
});

describe('within your own access', () => {
  it('a junior gets only what they reach, and is told so', async () => {
    script(
      () => [
        ['query_records', { path: '/crm/deals', fields: ['_id', 'title'] }],
        ['query_records', { path: '/insights/profitability' }],
        ['query_records', { path: '/billing/invoices' }],
        ['query_records', { path: '/hrms/employees' }],
        ['find_records', { type: 'employee', query: 'Nia' }],
        ['linked_records', { type: 'deal', record: id.shopDeal }],
        ['query_records', { path: '/api-tokens' }],
      ],
      () => [['give_answer', { answer: 'One deal.' }]]
    );
    const q = await askAs('salesJunior', 'Tell me everything');
    expect(outputs[0].data.rows).toEqual([{ _id: id.blogDeal, title: 'Blog build' }]);
    expect(outputs.slice(1, 4).every((o) => o.isError)).toBe(true);
    expect(outputs[4].data.records).toEqual([]);
    expect(outputs[5].isError && outputs[6].isError).toBe(true);
    expect(JSON.stringify(outputs)).not.toMatch(/Shop build|INV-7|Nia|1800/);
    expect(q.answer.limited).toBe('blocked');

    // Nothing refused, but the list is only their own.
    script(() => [['query_records', { path: '/crm/deals' }]], () => [['give_answer', { answer: '[1 deal](S1)' }]]);
    expect((await askAs('salesJunior', 'How many deals?')).answer.limited).toBe('scope');

    script(() => [['query_records', { path: '/crm/deals' }]], () => [['give_answer', { answer: 'Nothing to show' }]]);
    expect((await askAs('devJunior', 'Deals?')).answer.limited).toBe('blocked');
    expect(outputs[0].isError).toBe(true);
  });

  it('a record it did not read, cannot open or made up is never linked', async () => {
    const bad = { answer: `See [a deal](deal:${id.shopDeal}) and [this](https://evil.test/x) ![x](https://evil.test/y)` };
    script(() => [['query_records', { path: '/crm/deals', fields: ['_id'] }]], () => [['give_answer', bad]]);
    const q = await askAs('salesJunior', 'Deals?');
    expect(outputs.filter((o) => /Not shown to the user yet/.test(o.text))).toHaveLength(2);
    expect(q.answer).toMatchObject({ text: 'See a deal and this x', records: [], unsourced: true });
  });

  it('sends back numbers without a source, also when it answers in plain text', async () => {
    script(() => [['query_records', { path: '/crm/deals' }]], () => 'You won 3 deals.', () => 'You won [3 deals](S1).');
    const q = await askAs('ceo', 'Wins?');
    expect(told[1]).toMatch(/number without a link/);
    expect(q.answer).toMatchObject({ text: 'You won [3 deals](/crm/deals).', unsourced: false, sources: [{ id: 'S1', label: 'Deals', count: 3 }] });
  });

  it('hides an old answer once the access it was given under is gone', async () => {
    script(() => [['query_records', { path: '/crm/deals' }]], () => [['give_answer', { answer: '[1 deal](S1)' }]]);
    const q = await askAs('salesJunior', 'Deals?');
    await Role.updateOne({ name: 'salesJunior' }, { $set: { permissions: [T.CRM.LEAD.LIST] } });
    expect((await call('salesJunior', 'GET', `/ai/ask/${q.id}`)).body.data).toMatchObject({ hidden: true, answer: null });
    expect((await call('ceo', 'GET', `/ai/ask/${q.id}`)).status).toBe(404);
  });
});

describe('changes, saved views, limits', () => {
  it('changes nothing until it is confirmed, and then only once', async () => {
    await ProjectMember.create({ project: id.over, user: id.ceo, permissions: ['issue.issue.create', 'issue.issue.read', 'project.project.read'] });
    script(() => [['create_issue', { project: id.over, title: 'Chase Northwind' }]], () => [['give_answer', { answer: 'I suggested a task.' }]]);
    const q = await askAs('ceo', 'Make a task to chase Northwind');
    expect(q.actions).toEqual([expect.objectContaining({ tool: 'create_issue', status: 'pending' })]);
    expect(await Issue.countDocuments()).toBe(0);
    const url = `/ai/ask/${q.id}/actions/${q.actions[0].id}/confirm`;
    expect((await call('hr', 'POST', url)).status).toBe(404);
    const done = await call('ceo', 'POST', url);
    expect(done.body.data.actions[0]).toMatchObject({ status: 'done' });
    expect((await call('ceo', 'POST', url)).status).toBe(409);
    expect(await Issue.find().distinct('title')).toEqual(['Chase Northwind']);
  });

  it('keeps saved views, asks them again, and gives a follow-up its background', async () => {
    script(() => [['query_records', { path: '/crm/deals' }]], (o) => [['give_answer', { answer: `[${o[o.length - 1].data.matched} deals](S1)` }]]);
    const q = await askAs('ceo', 'How many deals?');
    expect((await call('ceo', 'PATCH', `/ai/ask/${q.id}`, { savedAs: 'Deals' })).body.data.savedAs).toBe('Deals');
    expect((await AskQuestion.findById(q.id).lean())!.expiresAt).toBeUndefined();
    await CrmDeal.deleteOne({ title: 'Old win' });
    expect((await call('ceo', 'POST', `/ai/ask/${q.id}/again`)).body.data.status).toBe('running');
    expect((await finished('ceo', q.id)).answer.text).toBe('[2 deals](/crm/deals)');
    expect((await call('ceo', 'GET', '/ai/ask')).body.data).toMatchObject({ saved: [{ savedAs: 'Deals' }], recent: [] });
    await askAs('ceo', 'And last year?', { followUpTo: q.id });
    expect(told[told.length - 1]).toMatch(/Earlier question: How many deals\?[\s\S]*2 deals/);
  });

  it('is off until switched on, stops at the monthly limit, and records each call', async () => {
    script(() => [['query_records', { path: '/crm/deals' }]]);
    // Each scripted turn costs 0.50: the second passes the limit, so there is no third.
    await AskSettings.updateOne({}, { monthlyLimitUsd: 0.9 });
    expect(await askAs('ceo', 'Loop')).toMatchObject({ status: 'failed', error: expect.stringMatching(/limit for this month/) });
    expect((await call('hr', 'POST', '/ai/ask', { question: 'Me too?' })).status).toBe(429);
    expect((await call('ceo', 'GET', '/ai/ask/settings')).body.data).toMatchObject({ spentUsd: 1, usage: [{ name: 'ceo', questions: 1, costUsd: 1 }], price: { input: 4, output: 20 } });
    await flushAuditLogs();
    expect(await AuditLog.countDocuments({ action: 'ai.ask.tool', user: id.ceo, actorType: 'ai' })).toBe(2);

    expect((await call('hr', 'PATCH', '/ai/ask/settings', { enabled: false })).status).toBe(403);
    expect((await call('ceo', 'PATCH', '/ai/ask/settings', { enabled: false })).body.data.enabled).toBe(false);
    expect((await call('ceo', 'POST', '/ai/ask', { question: 'Hi' })).status).toBe(403);
    expect((await call('ceo', 'GET', '/ai/ask/config')).body.data).toEqual({ enabled: false, starters: [] });
    env.claudeModel = 'some-new-model';
    expect((await call('ceo', 'PATCH', '/ai/ask/settings', { enabled: true })).body.message).toMatch(/price of some-new-model/);
    expect((await call('ceo', 'PATCH', '/ai/ask/settings', { enabled: true, inputPrice: 1, outputPrice: 2 })).body.data.enabled).toBe(true);
    env.claudeModel = 'claude-opus-5-5';
    const starters = (await call('hr', 'GET', '/ai/ask/config')).body.data.starters.map((s: { module: string }) => s.module);
    expect(new Set(starters)).toEqual(new Set(['hrms', 'pm']));
  });

  it('gives up after a fixed number of steps', async () => {
    script(() => [['query_records', { path: '/nope' }]]);
    expect(await askAs('ceo', 'Loop')).toMatchObject({ status: 'failed', error: expect.stringMatching(/No answer was found in time/) });
    expect(told).toContainEqual(expect.stringMatching(/You have 3 steps left/));
  });
});
