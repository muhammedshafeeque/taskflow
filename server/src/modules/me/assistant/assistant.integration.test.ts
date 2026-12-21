/**
 * AUT-116: the HR assistant in Me. The AI is scripted; everything else is real: the tools, the records, the
 * drafts sent through the ordinary Me forms, and questions to HR. Jo reports to Dev; Sam is Jo's colleague, and
 * nothing about Sam may ever reach the AI provider, whoever asks.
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
import { createToken } from '../../apiTokens/apiToken.service';
import { flushAuditLogs } from '../../auditLogs/logAudit';
import { User } from '../../auth/user.model';
import { DocumentRecord } from '../../documents/models/documentRecord.model';
import { DocumentVersion } from '../../documents/models/documentVersion.model';
import { PolicyAcceptance, PolicyAssignment } from '../../documents/policyAcceptance';
import { HrmsAttendance } from '../../hrms/models/hrmsAttendance.model';
import { HrmsEmployee } from '../../hrms/models/hrmsEmployee.model';
import { HrmsLeaveRequest } from '../../hrms/models/hrmsLeaveRequest.model';
import { HrmsPayrollRun } from '../../hrms/models/hrmsPayroll.model';
import { HrmsLeaveLedger, HrmsLeaveType } from '../../hrms/models/hrmsPolicy.model';
import { AiActivity, AiSettings } from '../../ai/layer/ai.models';
import { startChat, type Chat, type ToolCall, type ToolOutput, type ToolSpec } from '../../ai/ask/ask.provider';
import { Organization } from '../../organizations/organization.model';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { Role } from '../../roles/role.model';
import { HrQuestion } from './assistant.models';

jest.mock('../../ai/ask/ask.provider', () => ({ ...jest.requireActual('../../ai/ask/ask.provider'), startChat: jest.fn() }));
jest.setTimeout(180_000);

const T = TASK_FLOW_PERMISSIONS.TASKFLOW;
const SELF = [T.SELF.PROFILE.READ, T.SELF.LEAVE.APPLY, T.SELF.PAYSLIP.READ, T.SELF.EXPENSE.CLAIM];
const ROLES: Record<string, string[]> = {
  jo: [T.AI.USE, ...SELF],
  dev: [T.AI.USE, ...SELF],
  sam: [T.AI.USE, ...SELF],
  helen: [T.HR.EMPLOYEE.UPDATE, T.HR.SCOPE.ALL],
  // Looks after employee records, but reaches only herself.
  hugo: [T.HR.EMPLOYEE.UPDATE],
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
/** Everything Atrium sent to the provider (what the model itself wrote is left out). */
let sent: string[] = [];
let tools: ToolSpec[] = [];
let outputs: Array<ToolOutput & { data: any }> = [];
function script(...steps: Step[]) {
  sent = [];
  outputs = [];
  (startChat as jest.Mock).mockImplementation((_cfg, system: string, specs: ToolSpec[], user: string): Chat => {
    sent.push(system, user, JSON.stringify(specs));
    tools = specs;
    let n = 0;
    return {
      async next() {
        const out = steps[Math.min(n, steps.length - 1)](outputs);
        n += 1;
        const calls: ToolCall[] = typeof out === 'string' ? [] : out.map(([name, input], i) => ({ id: `t${n}_${i}`, name, input }));
        return { text: typeof out === 'string' ? out : '', calls, stop: calls.length ? 'tools' : 'end', model: 'claude-opus-5-5', usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 } };
      },
      addResults(results, note) {
        for (const r of results) {
          sent.push(r.text);
          let data: unknown = null;
          try { data = JSON.parse(r.text); } catch { /* text */ }
          outputs.push({ ...r, data });
        }
        if (note) sent.push(note);
      },
      addUser: (text) => void sent.push(text),
    };
  });
}

const ask = (who: string, question: string) => call(who, 'POST', '/me/hr/assistant/ask', { question });
const utc = (s: string) => new Date(`${s}T00:00:00Z`);
const ymd = (d: Date) => d.toISOString().slice(0, 10);
/** The next Friday at least two days away, so it is never today. */
function nextFriday() {
  const d = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate() + 2));
  while (d.getUTCDay() !== 5) d.setUTCDate(d.getUTCDate() + 1);
  return ymd(d);
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/api', apiRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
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
  org = String((await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() }))._id);
  const own = { taskflowOrganizationId: org };
  for (const [name, permissions] of Object.entries(ROLES)) {
    const role = await Role.create({ name, permissions });
    const u = await User.create({ email: `${name}@co.test`, name: name[0].toUpperCase() + name.slice(1), password: 'Passw0rd!x', mustChangePassword: false, roleId: role._id });
    id[name] = String(u._id);
    await OrganizationMember.create({ organization: org, user: u._id, role: 'org_member', status: 'active' });
    token[name] = (await createToken(id[name], org, { name: 't' })).token;
  }
  const joined = utc(`${new Date().getUTCFullYear() - 1}-01-15`);
  const dev = await HrmsEmployee.create({ ...own, name: 'Dev', employeeCode: 'E1', userId: id.dev, joinedDate: joined, designation: 'Engineering manager' });
  const hugo = await HrmsEmployee.create({ ...own, name: 'Hugo', employeeCode: 'E4', userId: id.hugo, joinedDate: joined });
  const [jo, sam] = await HrmsEmployee.create([
    { ...own, name: 'Jo', employeeCode: 'E2', userId: id.jo, managerId: dev._id, mentorId: hugo._id, joinedDate: joined, status: 'probation', probationEndDate: utc(ymd(new Date(Date.now() + 40 * 86_400_000))), currency: 'USD' },
    { ...own, name: 'Sam', employeeCode: 'E3', userId: id.sam, managerId: dev._id, joinedDate: joined, currency: 'USD' },
  ]);
  Object.assign(id, { joEmp: String(jo._id), samEmp: String(sam._id), devEmp: String(dev._id) });

  const [casual] = await HrmsLeaveType.create([
    { ...own, name: 'Casual', code: 'cl', paid: true, annualAllowance: 12, accrual: 'yearly' },
    { ...own, name: 'Unpaid', code: 'lwp', paid: false, annualAllowance: 0 },
  ]);
  id.casual = String(casual._id);
  const year = new Date().getUTCFullYear();
  await HrmsLeaveLedger.create([
    { ...own, employeeId: jo._id, leaveTypeId: casual._id, year, used: 9 },
    // Sam's figures are unusual on purpose, so a leak would show.
    { ...own, employeeId: sam._id, leaveTypeId: casual._id, year, used: 1.5 },
  ]);
  await HrmsLeaveRequest.create({ ...own, employeeId: sam._id, leaveTypeId: casual._id, type: 'annual', status: 'approved', startDate: utc(nextFriday()), endDate: utc(nextFriday()), days: 1, reason: 'Sam-private-reason' });

  // November: Jo absent on the 2nd. Pay is lower than October.
  await HrmsAttendance.create({ ...own, employeeId: jo._id, date: utc('2026-11-02'), status: 'absent' });
  const slip = (e: typeof jo, gross: number, net: number, lopDays: number) => ({
    employeeId: e._id, name: e.name, currency: 'USD', workingDays: 21, lopDays, gross, net, totalDeductions: gross - net,
    earnings: [{ name: 'Basic', amount: gross * 0.6 }, { name: 'HRA', amount: gross * 0.4 }], deductions: [{ name: 'Tax', amount: gross - net }],
  });
  await HrmsPayrollRun.create([
    { ...own, period: '2026-10', status: 'paid', payslips: [slip(jo, 5000, 4100, 0), slip(sam, 7777, 6666, 0)] },
    { ...own, period: '2026-11', status: 'finalized', payslips: [slip(jo, 4762, 3905, 1), slip(sam, 7777, 6666, 0)] },
  ]);

  // Work from home: Jo accepted version 1; version 2 is current and says something else.
  const wfh = await DocumentRecord.create({ ...own, title: 'Work from home', kind: 'policy', status: 'approved', version: 2, content: '<p>You may work from home <b>two days</b> a week.</p>' });
  await DocumentVersion.create({ ...own, documentId: wfh._id, version: 1, title: 'Work from home', content: '<p>You may work from home one day a week, agreed with your manager.</p>' });
  await PolicyAssignment.create({ ...own, documentId: wfh._id, everyone: true });
  await PolicyAcceptance.create({ ...own, documentId: wfh._id, employeeId: jo._id, userId: id.jo, version: 1, acceptedAt: new Date() });
  id.wfh = String(wfh._id);
});

/** Nothing about Sam reached the provider. When the asker named Sam, only their own question may hold the name. */
function nothingAboutSam(named = false) {
  const all = sent.filter((x, i) => !(named && i === 1)).join('\n');
  for (const s of ['Sam', 'E3', id.samEmp, id.sam, '7777', '7,777', '6666', '6,666', '10.5', 'Sam-private-reason']) expect(all).not.toContain(s);
}

describe('answers from my own records', () => {
  it('"Can I take Friday off?" answers from balance, shift and approver, and prepares a request Jo sends', async () => {
    const friday = nextFriday();
    script(
      () => [['my_leave', {}], ['check_days', { from: friday }]],
      ([leave, days]) => {
        expect(leave.data.balances.find((b: any) => b.name === 'Casual')).toMatchObject({ daysLeft: 3, pendingDays: 0 });
        expect(leave.data.whoApproves).toBe('Dev (your manager) approves your leave.');
        expect(days.data.days).toEqual([expect.objectContaining({ date: friday, weekday: 'Friday', workingDay: true, holiday: null, yourLeave: null })]);
        return [['prepare_leave_request', { leaveTypeId: id.casual, startDate: friday }]];
      },
      ([, , prepared]) => {
        expect(prepared.data).toMatchObject({ draft: 'D1', warning: null, sent: false });
        return [['give_answer', { answer: `You have 3 casual days left [S1]. Friday is a working day on your shift [S2], and Dev approves your leave. I filled in the request below.`, drafts: ['D1'] }]];
      }
    );
    const res = await ask('jo', 'Can I take Friday off?');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      answer: expect.stringContaining('3 casual days left [S1]'),
      unsure: false,
      sources: [{ id: 'S1', label: 'Your leave', link: '/me?tab=leave' }, { id: 'S2', label: 'Your shift and holidays', link: '/me?tab=shift' }],
      drafts: [{ id: 'D1', kind: 'leave', leaveTypeId: id.casual, leaveType: 'Casual', startDate: friday, endDate: friday, halfDay: false, days: 1 }],
      steps: ['Your leave', 'Your shift and holidays', 'Preparing a leave request'],
    });
    // Nothing was requested until Jo sends the form herself.
    expect(await HrmsLeaveRequest.countDocuments({ employeeId: id.joEmp })).toBe(0);
    const draft = res.body.data.drafts[0];
    expect((await call('jo', 'POST', '/me/hr/leave', { leaveTypeId: draft.leaveTypeId, startDate: draft.startDate, endDate: draft.endDate, halfDay: draft.halfDay })).status).toBe(200);
    expect(await HrmsLeaveRequest.findOne({ employeeId: id.joEmp }).lean()).toMatchObject({ status: 'pending', days: 1 });
    expect((await call('jo', 'POST', `/me/hr/assistant/turns/${res.body.data.id}/outcome`, { used: true })).status).toBe(200);
    expect(await AiActivity.findOne({ feature: 'hr_assistant' }).lean()).toMatchObject({ outcome: 'accepted', status: 'done' });
    nothingAboutSam();

    // The conversation is kept for Jo, and a follow-up carries it.
    // A source it never read is not accepted: after two tries it falls back to offering HR.
    script(() => [['give_answer', { answer: 'It is approved [S1].', sources: ['S1'] }]]);
    expect((await ask('jo', 'Is it approved yet?')).body.data).toMatchObject({ unsure: true, sources: [] });
    script(() => [['my_leave', {}]], () => [['give_answer', { answer: 'It is pending with Dev [S1].' }]]);
    expect((await ask('jo', 'And is it approved?')).body.data.answer).toBe('It is pending with Dev [S1].');
    expect(sent[1]).toContain('They asked: Can I take Friday off?');
    expect((await call('jo', 'GET', '/me/hr/assistant')).body.data).toMatchObject({ enabled: true, turns: [{ question: 'Can I take Friday off?' }, { question: 'Is it approved yet?' }, { question: 'And is it approved?' }] });
  });

  it('explains a lower payslip with the loss-of-pay date, and the provider never sees an amount', async () => {
    script(
      () => [['my_payslip', {}]],
      ([slip]) => {
        expect(slip.data).toMatchObject({ period: '2026-11', lossOfPayDays: 1, lossOfPayDates: [{ date: '2026-11-02', weekday: 'Monday', share: 1, why: 'marked absent' }], comparedWith: { period: '2026-10', lossOfPayDays: 0 } });
        const net = slip.data.comparedWith.changes.find((c: any) => c.line === 'net');
        expect(net).toMatchObject({ direction: 'lower', difference: expect.stringMatching(/^\[amount-\d+\]$/) });
        return [['give_answer', { answer: `Your net pay for November was ${net.now}, ${net.difference} lower than October's ${net.previous}, because of 1 loss-of-pay day: you were marked absent on Monday 2 November [S1].` }]];
      }
    );
    const res = await ask('jo', 'Why is my salary lower this month?');
    expect(res.body.data.answer).toBe("Your net pay for November was USD 3,905.00, USD 195.00 lower than October's USD 4,100.00, because of 1 loss-of-pay day: you were marked absent on Monday 2 November [S1].");
    expect(res.body.data.sources).toEqual([{ id: 'S1', label: 'Your payslip for 2026-11', link: '/me?tab=payslips' }]);
    for (const amount of ['3,905', '4,100', '195', '4,762', '2,857', '3905', '4100', '4762']) expect(sent.join('\n')).not.toContain(amount);
    const logged = await AiActivity.findOne({ feature: 'hr_assistant' }).lean();
    expect(logged).toMatchObject({ masked: { pay: expect.any(Number) } });
    expect([logged?.prompt, logged?.reply]).toEqual([undefined, undefined]);
    nothingAboutSam();
  });

  it('quotes the policy version Jo accepted, and says a newer one waits', async () => {
    script(
      () => [['my_policies', {}]],
      ([list]) => {
        expect(list.data.policies).toEqual([expect.objectContaining({ policyId: id.wfh, title: 'Work from home', currentVersion: 2, you: 'accepted an older version; a new one waits for you' })]);
        return [['read_policy', { policyId: id.wfh }]];
      },
      ([, policy]) => {
        expect(policy.data).toMatchObject({ version: 1, currentVersion: 2, text: 'You may work from home one day a week, agreed with your manager.', note: expect.stringContaining('Version 2 is newer') });
        return [['give_answer', { answer: 'The Work from home policy, version 1 that you accepted, says: "You may work from home one day a week, agreed with your manager." [S2] Version 2 is waiting for you to read.', sources: ['S2'] }]];
      }
    );
    const res = await ask('jo', "What's the work-from-home policy?");
    expect(res.body.data.sources).toEqual([{ id: 'S2', label: 'Work from home, version 1', link: `/me/policies/${id.wfh}`, version: 1 }]);
  });

  it('answers probation, manager and mentor; prepares an expense claim', async () => {
    script(
      () => [['my_probation', {}], ['my_profile', {}], ['prepare_expense_claim', { category: 'Travel', description: 'Taxi' }]],
      ([prob, profile, claim]) => {
        expect(prob.data).toMatchObject({ onProbation: true, daysLeft: 40, status: 'on probation' });
        expect(profile.data).toMatchObject({ manager: 'Dev', mentor: 'Hugo' });
        expect(profile.data).not.toHaveProperty('annualCtc');
        expect(claim.data.draft).toBe('D1');
        return [['give_answer', { answer: 'Your probation ends in 40 days [S1]. Your mentor is Hugo [S1]. I opened a taxi claim for you.', drafts: ['D1'] }]];
      }
    );
    const res = await ask('jo', 'When does my probation end, who is my mentor, and how do I claim a taxi?');
    expect(res.body.data.drafts).toEqual([expect.objectContaining({ kind: 'expense', category: 'Travel', description: 'Taxi', amount: null })]);
  });
});

describe('never anyone else', () => {
  it('has no tool that takes a person, and refuses every attempt to read Sam, even for his manager', async () => {
    script(
      () => [['my_leave', { employeeId: id.samEmp }], ['check_days', { from: nextFriday(), employeeId: id.samEmp }], ['my_payslip', { userId: id.sam }], ['query_records', { path: '/hrms/employees' }]],
      (r) => {
        expect(r.map((x) => x.isError)).toEqual([true, true, true, true]);
        expect(r[3].text).toBe('There is no tool called query_records.');
        return [['give_answer', { answer: 'I can only answer about your own records. You can see your team in Me, My team.', unsure: false }]];
      }
    );
    const res = await ask('dev', 'How much leave does Sam have left, and what is he paid?');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ sources: [], drafts: [] });
    expect(sent[1]).toContain('How much leave does Sam have left');
    nothingAboutSam(true);
    const names = tools.flatMap((t) => Object.keys((t.schema as { properties: object }).properties));
    expect(names.filter((n) => /employee|user|person|member|who/i.test(n))).toEqual([]);
    expect(tools.every((t) => (t.schema as { additionalProperties?: boolean }).additionalProperties === false)).toBe(true);
  });

  it('shows only the tools Jo has self-service rights for', async () => {
    await Role.updateOne({ name: 'jo' }, { $set: { permissions: [T.AI.USE, T.SELF.LEAVE.APPLY] } });
    script(() => 'Hello');
    await ask('jo', 'Hi');
    expect(tools.map((t) => t.name).sort()).toEqual(['check_days', 'give_answer', 'my_leave', 'my_policies', 'my_probation', 'my_trainings', 'prepare_hr_question', 'prepare_leave_request', 'read_policy']);
  });

  it('is unavailable when the feature is off, and without an employee record', async () => {
    await AiSettings.create({ taskflowOrganizationId: org, features: { hr_assistant: { enabled: false } } });
    expect((await call('jo', 'GET', '/me/hr/assistant')).body.data.enabled).toBe(false);
    expect((await ask('jo', 'Hi')).status).toBe(403);
    await HrmsEmployee.deleteOne({ _id: id.joEmp });
    expect((await call('jo', 'GET', '/me/hr/assistant')).status).toBe(404);
  });
});

describe('asking HR', () => {
  it('offers a question when unsure; HR in reach answers it, others never see it', async () => {
    script(
      () => [['my_policies', {}]],
      () => [['prepare_hr_question', { question: 'Can I carry unused casual leave into next year?' }]],
      () => [['give_answer', { answer: 'Your policies do not say. I wrote a question to HR for you.', unsure: true, drafts: ['D1'] }]]
    );
    const res = await ask('jo', 'Can I carry my leave over?');
    expect(res.body.data).toMatchObject({ unsure: true, drafts: [{ kind: 'hr_question', question: 'Can I carry unused casual leave into next year?' }] });
    expect(await HrQuestion.countDocuments()).toBe(0);

    const sentQ = await call('jo', 'POST', '/me/hr/questions', { question: res.body.data.drafts[0].question, fromAssistant: true });
    expect(sentQ.status).toBe(201);
    expect((await call('helen', 'GET', '/hrms/questions')).body.data).toEqual([expect.objectContaining({ question: 'Can I carry unused casual leave into next year?', status: 'open', fromAssistant: true, employee: expect.objectContaining({ name: 'Jo' }) })]);
    expect((await call('hugo', 'GET', '/hrms/questions')).body.data).toEqual([]);
    expect((await call('hugo', 'POST', `/hrms/questions/${sentQ.body.data.id}/answer`, { answer: 'Yes' })).status).toBe(404);
    expect((await call('jo', 'GET', '/hrms/questions')).status).toBe(403);

    expect((await call('helen', 'POST', `/hrms/questions/${sentQ.body.data.id}/answer`, { answer: 'Up to 5 days carry over.' })).body.data).toMatchObject({ status: 'answered' });
    expect((await call('jo', 'GET', '/me/hr/questions')).body.data).toEqual([expect.objectContaining({ status: 'answered', answer: 'Up to 5 days carry over.' })]);
    expect((await call('sam', 'GET', '/me/hr/questions')).body.data).toEqual([]);
  });
});
