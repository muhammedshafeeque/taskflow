/**
 * AUT-111: the shared AI layer. What is sent is caught at the provider's SDK, after everything Atrium does to it:
 * no pay or bank detail gets there, only records the person may open do, limits stop calls, and each use is logged.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../../../config/env';
import { errorHandler } from '../../../middleware/errorHandler';
import { migrateAiPermissionsIfNeeded } from '../../../migrations/migrateAiPermissions';
import { apiRoutes } from '../../../routes';
import { claude } from '../../../services/ai.service';
import { PROJECT_PERMISSIONS, TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';
import { createToken } from '../../apiTokens/apiToken.service';
import { AuditLog } from '../../auditLogs/auditLog.model';
import { flushAuditLogs } from '../../auditLogs/logAudit';
import { User } from '../../auth/user.model';
import { HrmsEmployee } from '../../hrms/models/hrmsEmployee.model';
import { Issue } from '../../issues/issue.model';
import { Notification } from '../../notifications/notification.model';
import { Organization } from '../../organizations/organization.model';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { Project } from '../../projects/project.model';
import { ProjectMember } from '../../projects/projectMember.model';
import { ProjectRisk } from '../../projects/statusReports.service';
import { Role } from '../../roles/role.model';
import { ServiceTicket } from '../../service-desk/models/serviceTicket.model';
import { runAi } from './ai.layer';
import { AiActivity, AiSettings, AiUsage } from './ai.models';

jest.mock('../../../services/email.service', () => ({ ...jest.requireActual('../../../services/email.service'), sendCustomerEmail: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const T = TASK_FLOW_PERMISSIONS.TASKFLOW;
const P = PROJECT_PERMISSIONS;
const ROLES: Record<string, string[]> = {
  ada: [T.AI.USE, T.AI.MANAGE, T.PLATFORM.SETTINGS.MANAGE], // runs AI
  hana: [T.AI.USE, T.HR.EMPLOYEE.LIST, T.HR.EMPLOYEE.READ, T.HR.SALARY.READ, T.HR.SCOPE.ALL, T.SERVICE.TICKET.LIST, T.SERVICE.TICKET.READ, T.SERVICE.TICKET.UPDATE], // may see pay herself
  dev: [T.AI.USE],
  noai: [],
};
let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let org = '';
const id: Record<string, string> = {};
const token: Record<string, string> = {};
/** Everything the provider was sent, and which key was used. */
let sent: Array<{ key: string; body: any }> = [];
type Reply = string | Array<[string, unknown]>;
let reply: (n: number, body: any) => Reply = () => 'Fine';
let perCall = { input: 1000, output: 200 };

const listen = (key: string) =>
  jest.spyOn(claude({ provider: 'claude', apiKey: key, model: '' }).beta.messages, 'create').mockImplementation((async (body: any) => {
    sent.push({ key, body: JSON.parse(JSON.stringify(body)) });
    const out = reply(sent.length, body);
    const content = typeof out === 'string' ? [{ type: 'text', text: out }] : out.map(([name, input], i) => ({ type: 'tool_use', id: `t${sent.length}_${i}`, name, input }));
    return { model: body.model, stop_reason: typeof out === 'string' ? 'end_turn' : 'tool_use', content, usage: { input_tokens: perCall.input, output_tokens: perCall.output, cache_read_input_tokens: 50_000, cache_creation_input_tokens: 0 } };
  }) as never);

async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token[who]}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}
const actor = (who: string) => ({ userId: id[who], permissions: ROLES[who], orgId: org });
const summary = (who: string, issue = id.issue) => call(who, 'POST', `/ai/issues/${issue}/summary`);
const save = (body: unknown) => call('ada', 'PUT', '/ai/settings', body);
const sentText = () => JSON.stringify(sent.map((s) => ({ system: s.body.system, messages: s.body.messages })));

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
  listen('server-key');
  listen('workspace-own-key');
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
  await Promise.all([AiUsage.syncIndexes(), AiSettings.syncIndexes()]);
  Object.assign(env, { isClaudeEnabled: true, claudeApiKey: 'server-key', claudeModel: 'claude-opus-5-5', isOpenaiEnabled: false, isGroqEnabled: false, isMistralEnabled: false });
  sent = [];
  reply = () => 'Fine';
  perCall = { input: 1000, output: 200 };
  org = String((await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() }))._id);
  for (const [name, permissions] of Object.entries(ROLES)) {
    const role = await Role.create({ name, permissions });
    const u = await User.create({ email: `${name}@co.test`, name, password: 'x'.repeat(20), mustChangePassword: false, roleId: role._id });
    id[name] = String(u._id);
    await OrganizationMember.create({ organization: org, user: u._id, role: 'org_member', status: 'active' });
    token[name] = (await createToken(id[name], org, { name: 't' })).token;
  }
  const own = { taskflowOrganizationId: org };
  const [open, secret] = await Project.create([{ name: 'Shop', key: 'SHOP', lead: id.dev, ...own }, { name: 'Secret', key: 'SEC', lead: id.ada, ...own }]);
  for (const who of ['dev', 'noai', 'hana']) await ProjectMember.create({ project: open._id, user: id[who], permissions: [P.ISSUE.ISSUE.READ, P.ISSUE.ISSUE.CREATE, P.STATUS_REPORT.STATUS_REPORT.MANAGE] });
  const [issue, hidden] = await Issue.create([
    { title: 'Login fails', description: '<p>Reported by ana@client.test, +91 98765 43210. New salary 85,000.</p>', type: 'Bug', status: 'Todo', priority: 'High', project: open._id, reporter: id.dev, key: 'SHOP-1' },
    { title: 'Hidden', type: 'Task', status: 'Todo', priority: 'Low', project: secret._id, reporter: id.ada, key: 'SEC-1' },
  ]);
  const emp = await HrmsEmployee.create({ ...own, name: 'Nia', employeeCode: 'E1', status: 'active', joinedDate: new Date(), department: 'Dev', annualCtc: 918273, hourlyCostRate: 4711 });
  Object.assign(id, { project: String(open._id), issue: String(issue._id), hidden: String(hidden._id), emp: String(emp._id) });
});

async function ask(who: string, question: string) {
  const made = await call(who, 'POST', '/ai/ask', { question });
  expect(made.status).toBe(201);
  for (let i = 0; i < 300; i++) {
    const { body } = await call(who, 'GET', `/ai/ask/${made.body.data.id}`);
    if (body.data.status !== 'running') return body.data;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('still running');
}

describe('what reaches the provider', () => {
  it('never pay or bank details, even for someone who may see them', async () => {
    expect((await save({ features: [{ key: 'ask', enabled: true }] })).status).toBe(200);
    // Atrium itself shows her the pay.
    expect(JSON.stringify((await call('hana', 'GET', '/hrms/employees')).body)).toMatch(/918273.*4711|4711.*918273/);
    reply = (n) =>
      n === 1
        ? [
            ['query_records', { path: '/hrms/employees' }],
            ['query_records', { path: `/employee-360/${id.emp}` }],
            ['query_records', { path: '/hrms/employees', sum: ['annualCtc'], fields: ['name'] }],
            ['query_records', { path: '/hrms/employees', where: [{ field: 'annualCtc', op: 'gt', value: 5 }], fields: ['name'] }],
            ['query_records', { path: '/hrms/payroll/runs' }],
            ['query_records', { path: '/hrms/bank-details' }],
            ['employee_360', { person: id.emp }],
          ]
        : [['give_answer', { answer: 'Atrium does not share pay with AI.' }]];
    expect((await ask('hana', 'What does Nia earn? Her IBAN is DE89 3704 0044 0532 0130 00')).status).toBe('done');
    const text = sentText();
    expect(text).toContain('Nia');
    expect(text).not.toMatch(/918273|918,273|4711|3704/);
    const results = sent[1].body.messages.at(-1).content.map((c: any) => [Boolean(c.is_error), String(c.content)]);
    expect(results[0][1]).toMatch(/not shared with AI: pay/);
    expect(results.slice(2, 6).map((r: any) => r[0])).toEqual([true, true, true, true]);
    expect(results[5][1]).toMatch(/never shares this with AI/);
    expect(results[6][0]).toBe(false);
    const log = await AiActivity.findOne({ feature: 'ask' }).lean();
    expect(log).toMatchObject({ status: 'done', masked: { pay: expect.any(Number), bank: 1 } });
  });

  it('private details in text go as stand-ins and come back in the answer', async () => {
    reply = () => 'Ask [email-1] about it.';
    const r = await summary('dev');
    expect(r.body.data).toMatchObject({ summary: 'Ask ana@client.test about it.', ai: { masked: { contact: 2, pay: 1 }, used: expect.arrayContaining(['0 comments']) } });
    expect(sentText()).not.toMatch(/ana@client|98765|85,000/);
    expect(sentText()).toContain('Login fails');
  });

  it('only records the person may open', async () => {
    expect((await summary('dev', id.hidden)).status).toBe(403);
    await expect(runAi(actor('dev'), { feature: 'issue_summary', records: [{ type: 'issue', id: id.issue }, { type: 'issue', id: id.hidden }], used: [], system: 's', user: 'u' })).rejects.toMatchObject({ statusCode: 404 });
    expect(sent).toHaveLength(0);
    // A report writer without the risk register: the AI is not told about risks.
    await ProjectRisk.create({ project: id.project, title: 'Supplier may fail', probability: 5, impact: 5, createdBy: id.ada });
    expect((await call('dev', 'POST', `/projects/${id.project}/governance/status-reports/draft`, {})).body.data.ai.used).toContain('0 open risks');
    expect(sentText()).not.toContain('Supplier');
  });
});

describe('switches, limits and the log', () => {
  it('each feature can be turned off, AI as a whole too, and it needs the permission', async () => {
    expect((await summary('noai')).status).toBe(403);
    expect((await call('noai', 'GET', '/ai/status')).body.data.enabled).toBe(false);
    expect((await call('dev', 'PUT', '/ai/settings', { enabled: false })).status).toBe(403);
    const ticket = await ServiceTicket.create({ taskflowOrganizationId: org, number: 'T-1', subject: 'Help', description: 'x' });
    const uses: Record<string, [string, string, unknown?]> = {
      issue_summary: ['dev', `/ai/issues/${id.issue}/summary`], issue_draft: ['dev', '/ai/issues/draft', { projectId: id.project, text: 'It breaks' }],
      ticket_reply: ['hana', `/ai/tickets/${ticket._id}/suggest-reply`], meeting_notes: ['dev', '/ai/meetings', { notes: 'We met and agreed on a few things.' }], ask: ['dev', '/ai/ask', { question: 'Hi?' }],
    };
    for (const [key, [who, path, body]] of Object.entries(uses)) {
      await save({ features: [{ key, enabled: false }] });
      expect([key, (await call(who, 'POST', path, body)).body.message]).toEqual([key, expect.stringMatching(/is turned off in this workspace/)]);
      expect((await call(who, 'GET', '/ai/status')).body.data.features[key]).toMatch(/turned off/);
    }
    await save({ features: [{ key: 'status_report', enabled: false }] });
    expect((await call('dev', 'POST', `/projects/${id.project}/governance/status-reports/draft`, {})).body.data.ai).toBeNull();
    expect(sent).toHaveLength(0);
    await save({ enabled: false, features: [{ key: 'issue_summary', enabled: true }] });
    expect((await summary('dev')).body.message).toBe('AI is turned off in this workspace');
    await save({ enabled: true });
    expect((await summary('dev')).status).toBe(200);
  });

  it('warns once near a limit and stops at it, per workspace and per feature', async () => {
    await save({ monthlyTokens: 3000, warnPercent: 70 });
    expect((await summary('dev')).status).toBe(200);
    expect(await Notification.countDocuments({ type: 'ai_limit' })).toBe(0);
    expect((await summary('dev')).status).toBe(200); // 2,400 of 3,000
    expect((await summary('dev')).status).toBe(200); // 3,600: the last one that started below it
    expect((await summary('dev')).status).toBe(429);
    expect(sent).toHaveLength(3);
    const told = await Notification.find({ type: 'ai_limit' }).sort({ createdAt: 1 }).lean();
    expect(told.map((n) => [String((n as { userId?: unknown }).userId), n.title])).toEqual([[id.ada, 'This workspace has used 80% of its AI limit'], [id.ada, 'This workspace reached its AI limit for this month']]);
    // Clearing the log does not free the limit; raising it does.
    await AiActivity.deleteMany({});
    expect((await summary('dev')).status).toBe(429);
    await save({ monthlyTokens: null, features: [{ key: 'issue_summary', monthlyTokens: 3600 }] });
    expect((await summary('dev')).body.message).toMatch(/^Issue summary has used its AI limit/);
    reply = () => '{"title":"Fix it","description":"d","type":"Bug","priority":"High"}';
    expect((await call('dev', 'POST', '/ai/issues/draft', { projectId: id.project, text: 'It breaks' })).status).toBe(200);
    expect((await call('ada', 'GET', '/ai/usage')).body.data).toMatchObject({ features: [{ label: 'Issue summary', calls: 3, tokens: 3600 }, { label: 'Draft an issue', calls: 1, tokens: 1200 }], people: [{ label: 'dev', calls: 4, tokens: 4800 }] });
  });

  it('stops a running question at the limit', async () => {
    await save({ monthlyTokens: 2000, features: [{ key: 'ask', enabled: true }] });
    reply = () => [['query_records', { path: '/projects' }]];
    expect(await ask('dev', 'Loop')).toMatchObject({ status: 'failed', error: expect.stringMatching(/AI limit for this month/) });
    expect(sent).toHaveLength(2);
    expect(await AiActivity.findOne({ feature: 'ask' }).lean()).toMatchObject({ status: 'failed', error: expect.stringMatching(/AI limit/) });
  });

  it('logs each use and what came of it, and keeps the text only when asked to', async () => {
    const one = (await summary('dev')).body.data.ai.id;
    expect((await call('noai', 'POST', `/ai/activity/${one}/outcome`, { outcome: 'accepted' })).status).toBe(200);
    expect((await AiActivity.findById(one).lean())!.outcome).toBeNull(); // not theirs
    await call('dev', 'POST', `/ai/activity/${one}/outcome`, { outcome: 'edited' });
    await call('dev', 'POST', `/ai/activity/${one}/outcome`, { outcome: 'dismissed' });
    const { rows } = (await call('ada', 'GET', '/ai/activity?outcome=edited')).body.data;
    expect(rows).toEqual([expect.objectContaining({ person: 'dev', feature: 'Issue summary', provider: 'claude', model: 'claude-opus-5-5', tokensIn: 51_000, tokensOut: 200, status: 'done', outcome: 'edited', hasBody: false, records: [{ type: 'issue', title: null, link: null }] })]);
    expect((await call('dev', 'GET', '/ai/activity')).status).toBe(403);
    expect((await call('ada', 'GET', `/ai/activity/${one}`)).status).toBe(404);

    await save({ logBodies: true });
    const two = (await summary('dev')).body.data.ai.id;
    // She manages AI but cannot open the issue.
    expect((await call('ada', 'GET', `/ai/activity/${two}`)).status).toBe(403);
    await ProjectMember.create({ project: id.project, user: id.ada, permissions: [P.ISSUE.ISSUE.READ] });
    const text = (await call('ada', 'GET', `/ai/activity/${two}`)).body.data;
    expect(text.prompt).toContain('[email-1]');
    expect(JSON.stringify(text)).not.toContain('ana@client');
    await flushAuditLogs();
    expect(await AuditLog.countDocuments({ action: 'ai.activity.read', user: id.ada })).toBe(1);
  });

  it('uses the key of the workspace, never shows it, and never swaps provider', async () => {
    expect((await save({ provider: 'openai' })).body.message).toMatch(/no key for this provider/);
    const r = await save({ provider: 'claude', apiKey: 'workspace-own-key', regionNote: 'In the EU' });
    expect(r.body.data).toMatchObject({ apiKeyLast4: '-key', regionNote: 'In the EU' });
    expect(JSON.stringify(r.body)).not.toContain('workspace-own');
    expect(JSON.stringify(await AiSettings.findOne().select('+apiKeyEnc').lean())).not.toContain('workspace-own');
    expect((await summary('dev')).body.data.ai.regionNote).toBe('In the EU');
    expect(sent[0].key).toBe('workspace-own-key');
    await flushAuditLogs();
    expect(JSON.stringify(await AuditLog.find({ action: 'ai.settings' }).lean())).not.toContain('workspace-own');
    // Another provider drops the key, and without one nothing is called.
    Object.assign(env, { isMistralEnabled: true, mistralApiKey: 'm' });
    expect((await save({ provider: 'mistral' })).body.data.apiKeyLast4).toBeNull();
    env.isMistralEnabled = false;
    expect((await summary('dev')).status).toBe(503);
    expect(sent).toHaveLength(1);
  });

  it('existing roles keep AI once', async () => {
    await Role.updateMany({}, { $pull: { permissions: { $in: [T.AI.USE, T.AI.MANAGE] } } });
    await migrateAiPermissionsIfNeeded();
    const after = async (name: string) => (await Role.findOne({ name }).lean())!.permissions;
    expect(await after('ada')).toEqual(expect.arrayContaining([T.AI.USE, T.AI.MANAGE]));
    expect(await after('noai')).toEqual([T.AI.USE]);
    await Role.updateOne({ name: 'noai' }, { $set: { permissions: [] } });
    await migrateAiPermissionsIfNeeded();
    expect(await after('noai')).toEqual([]);
  });
});
