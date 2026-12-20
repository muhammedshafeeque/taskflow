/** AUT-113: the signed-off Northwind requirement becomes a backlog. The AI is scripted; the rest goes through the real REST API. */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../../../config/env';
import { errorHandler } from '../../../middleware/errorHandler';
import { apiRoutes } from '../../../routes';
import { callModel } from '../../../services/ai.service';
import { PROJECT_PERMISSIONS as P } from '../../../shared/constants/permissions';
import { AiActivity } from '../../ai/layer/ai.models';
import { createToken } from '../../apiTokens/apiToken.service';
import { flushAuditLogs } from '../../auditLogs/logAudit';
import { User } from '../../auth/user.model';
import { Comment } from '../../comments/comment.model';
import { CustomerOrg } from '../../customer-portal/customer-org/customerOrg.model';
import { CustomerProjectMapping } from '../../customer-portal/customer-project-mapping/customerProjectMapping.model';
import { CustomerRole } from '../../customer-portal/customer-role/customerRole.model';
import { CustomerUser } from '../../customer-portal/customer-user/customerUser.model';
import { Issue } from '../../issues/issue.model';
import { Organization } from '../../organizations/organization.model';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { Project } from '../../projects/project.model';
import { ProjectMember } from '../../projects/projectMember.model';
import { Role } from '../../roles/role.model';
import { TestCase } from '../../testCases/testCase.model';
import { WorkLog } from '../../workLogs/workLog.model';
import { ChangeRequest, Requirement } from '../requirement.models';
import { Likeness, estimateFrom } from './plan.estimates';
import { RequirementPlan, RequirementStory } from './plan.models';
import { flushPlans } from './plan.service';

jest.mock('../../../services/ai.service', () => ({ ...jest.requireActual('../../../services/ai.service'), callModel: jest.fn() }));
jest.mock('../../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let org = '';
let shop = '';
let req = '';
const id: Record<string, string> = {};
const token: Record<string, string> = {};
let sent: Array<{ system: string; user: string }> = [];
let outline: unknown;
let details: (user: string) => unknown;

async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token[who]}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}
const plan = (method = 'GET', path = '', body?: unknown, who = 'priya') => call(who, method, `/projects/${shop}/requirements/${req}/plan${path}`, body);
const planned = async () => {
  const r = await plan('POST');
  expect(r.body.message).toBeUndefined();
  await flushPlans();
  return (await plan()).body.data;
};
const crit = (then: string, more = {}) => ({ was: null, given: 'a full basket', when: 'the customer pays', then, test: { title: `Test: ${then}`, steps: '1. Pay', expected: then }, ...more });
const OUTLINE = {
  epics: [{ ref: 'N1', title: 'Checkout', description: 'Pay online' }, { ref: 'N2', title: 'Unused' }],
  stories: [
    { action: 'new', ref: null, title: 'Pay an order by credit card', description: 'A customer pays the basket by credit card.', epic: 'N1', priority: 'high', why: 'Customers pay by card' },
    { action: 'new', ref: null, title: 'Send the order confirmation email', description: 'A customer gets an email.', epic: 'N1', priority: 'nope', why: 'A confirmation follows' },
    { action: 'change', ref: 'S7', title: 'Does not exist' },
  ],
  questions: ['What happens when a payment fails?', 'Which languages?'],
};
const both = (user: string) => ({ stories: [...user.matchAll(/^Story (\d+): (.*)$/gm)].map(([, n, title]) => ({ n: Number(n), criteria: [crit(`${title} works`), crit(`${title} is logged`, { test: null })] })) });
const version = (n: number, content: string, signed = true) => ({ version: n, content, createdAt: new Date(), sentAt: new Date(), sentBy: id.priya, ...(signed ? { signOff: { decision: 'signed', by: { name: 'Sam' }, at: new Date() } } : {}) });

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
  Object.assign(env, { isClaudeEnabled: true, claudeApiKey: 'k' });
  (callModel as jest.Mock).mockImplementation(async (_cfg, r: { system: string; user: string }) => {
    sent.push(r);
    const reply = r.system.startsWith('You plan software') ? outline : details(r.user);
    return { text: JSON.stringify(reply), model: 'm', refused: false, usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 } };
  });
});
afterAll(async () => {
  await flushPlans();
  await flushAuditLogs();
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  await flushPlans();
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  await Promise.all([RequirementPlan, RequirementStory, Issue, ProjectMember].map((m) => (m as mongoose.Model<any>).syncIndexes()));
  sent = [];
  outline = OUTLINE;
  details = both;
  const by = new mongoose.Types.ObjectId();
  org = String((await Organization.create({ name: 'Co', slug: 'co', createdBy: by }))._id);
  const all = [P.ISSUE.ISSUE.READ, P.ISSUE.ISSUE.CREATE, P.ISSUE.ISSUE.UPDATE, P.WORK_LOG.WORK_LOG.READ, P.TEST_MANAGEMENT.SUITE.READ, P.TEST_MANAGEMENT.SUITE.UPDATE, P.REQUIREMENT.REQUIREMENT.READ, P.REQUIREMENT.REQUIREMENT.MANAGE, P.ISSUE.COMMENT.CREATE];
  for (const name of ['priya', 'ben']) {
    const role = await Role.create({ name, permissions: ['taskflow.ai.use'] });
    const u = await User.create({ name, email: `${name}@co.test`, password: 'x'.repeat(20), roleId: role._id, mustChangePassword: false });
    id[name] = String(u._id);
    await OrganizationMember.create({ organization: org, user: u._id, role: 'org_member', status: 'active' });
    token[name] = (await createToken(id[name], org, { name: 't' })).token;
  }
  const setup = { lead: id.priya, taskflowOrganizationId: org, issueTypes: [{ id: 'e', name: 'Epic', order: 0 }, { id: 's', name: 'Story', order: 1 }, { id: 'b', name: 'Bug', order: 2 }], priorities: [{ id: 'h', name: 'High', order: 0 }, { id: 'm', name: 'Medium', order: 1 }], statuses: [{ id: 't', name: 'Todo', order: 0, isClosed: false }, { id: 'd', name: 'Done', order: 1, isClosed: true }] };
  const [p, past, secret] = await Project.create([{ ...setup, name: 'Northwind shop', key: 'SHOP' }, { ...setup, name: 'Old shop', key: 'OLD' }, { ...setup, name: 'Secret', key: 'SEC' }]);
  shop = String(p._id);
  const pm = await Role.create({ name: 'PM', permissions: all, projectId: p._id });
  const ba = await Role.create({ name: 'BA', permissions: all.filter((x) => x !== P.TEST_MANAGEMENT.SUITE.UPDATE), projectId: p._id });
  await ProjectMember.create([{ project: p._id, user: id.priya, role: pm._id }, { project: past._id, user: id.priya, role: pm._id }, { project: p._id, user: id.ben, role: ba._id }]);
  const done = async (project: unknown, key: string, title: string, minutes: number[]) => {
    const i = await Issue.create({ project, key, title, type: 'Story', status: 'Done', reporter: id.priya });
    for (const minutesSpent of minutes) await WorkLog.create({ issue: i._id, author: id.priya, minutesSpent, date: new Date() });
  };
  await done(past._id, 'OLD-1', 'Pay by credit card', [300, 180]);
  await done(past._id, 'OLD-2', 'Refund a credit card order', [240]);
  await done(past._id, 'OLD-3', 'Pay a basket by credit card later', []);
  await done(secret._id, 'SEC-1', 'Pay an order by credit card', [6000]);
  await Issue.create({ project: p._id, key: 'SHOP-1', title: 'Send order confirmation email', type: 'Story', status: 'Todo', reporter: id.priya });
  const customer = await CustomerOrg.create({ name: 'Northwind', slug: 'nw', contactEmail: 'hi@nw.test', taskflowOrganizationId: org, createdBy: by });
  const cRole = await CustomerRole.create({ customerOrgId: customer._id, name: 'c', permissions: ['customer.requirement.requirement.list'] });
  const sam = await CustomerUser.create({ customerOrgId: customer._id, name: 'Sam', email: 'sam@nw.test', password: 'Passw0rd!x', roleId: cRole._id, status: 'active' });
  token.sam = jwt.sign({ sub: String(sam._id), userType: 'customer', type: 'access' }, env.jwtSecret, { expiresIn: '1h' });
  await CustomerProjectMapping.create({ customerOrgId: customer._id, projectId: p._id, mappedBy: by });
  req = String((await Requirement.create({ project: p._id, key: 'REQ-1', title: 'Checkout', status: 'signed_off', createdBy: id.priya, versions: [version(1, 'Customers pay by card. A confirmation follows.')] }))._id);
});

const chosen = (v: any, pick: (i: any) => boolean = () => true) => v.plan.items.filter(pick).map((i: any) => ({ id: i.id }));
const coverage = async () => (await call('priya', 'GET', `/projects/${shop}/requirements/coverage`)).body.data[0];

it('proposes first, with cited estimates, and creates only what was chosen', async () => {
  const v = await planned();
  expect(v.plan).toMatchObject({ status: 'ready', version: 1, baseVersion: null });
  expect(v.plan.items.map((i: any) => [i.kind, i.title])).toEqual([['epic', 'Checkout'], ['story', 'Pay an order by credit card'], ['story', 'Send the order confirmation email']]);
  const [epic, pay, mail] = v.plan.items;
  expect(pay).toMatchObject({ epicItemId: epic.id, priority: 'High', issueType: 'Story', estimateMinutes: 480 });
  // Hours really logged, only from projects this person is on, never from work without time.
  expect(pay.estimate).toMatchObject({ low: 240, high: 480, minutes: 480 });
  expect(pay.estimate.examples.map((e: any) => [e.key, e.minutes])).toEqual([['OLD-1', 480], ['OLD-2', 240]]);
  expect(mail).toMatchObject({ estimate: null, estimateMinutes: null, priority: null, duplicates: [{ key: 'SHOP-1' }] });
  // A criterion without a test case gets one.
  expect(pay.criteria[1].test).toMatchObject({ title: 'Pay an order by credit card is logged', expected: 'Pay an order by credit card is logged' });
  expect([await Issue.countDocuments({ project: shop }), await TestCase.countDocuments(), (await coverage()).stories]).toEqual([1, 0, []]);

  const lonely = await plan('POST', '/create', { items: [{ id: pay.id }] });
  expect(lonely.body.data.plan.items[1]).toMatchObject({ status: 'failed', error: expect.stringContaining('epic') });
  const items = [{ id: pay.id, title: 'Pay by card', estimateMinutes: 600 }, { id: epic.id }];
  await Promise.all([plan('POST', '/create', { items }), plan('POST', '/create', { items })]);
  const made = await Issue.find({ project: shop, title: { $in: ['Checkout', 'Pay by card'] } }).sort({ rank: 1 }).lean();
  expect(made.map((i) => [i.type, i.title])).toEqual([['Epic', 'Checkout'], ['Story', 'Pay by card']]);
  expect(made[1]).toMatchObject({ parent: made[0]._id, priority: 'High', timeEstimateMinutes: 600, reporter: new mongoose.Types.ObjectId(id.priya) });
  expect(made[1].description).toMatch(/Acceptance criteria.*<strong>Given<\/strong> a full basket.*From REQ-1 version 1/s);
  const c = await coverage();
  expect(c).toMatchObject({ key: 'REQ-1', signedVersion: 1, plannedVersion: 1, criteria: 2, covered: 2, stories: [{ title: 'Pay by card' }] });
  expect(await TestCase.countDocuments({ linkedIssueId: made[1]._id })).toBe(2);
  expect((await AiActivity.find({ feature: 'requirement_plan' }).lean()).map((a) => a.outcome)).toEqual(['edited', 'edited']);
});

it('a new version proposes only the changes, and keeps what people wrote', async () => {
  await plan('POST', '/create', { items: chosen(await planned()) });
  const [pay, mail] = await Promise.all(['Pay an order by credit card', 'Send the order confirmation email'].map((title) => Issue.findOne({ title, project: shop }).lean()));
  const before = (await RequirementStory.findOne({ issueId: pay!._id }).lean())!;
  await Issue.updateOne({ _id: pay!._id }, { $set: { description: '<p>Edited by Dev</p>' } });
  const cr = await ChangeRequest.create({ project: shop, key: 'CR-1', title: 'Wallets', createdBy: id.priya });
  await Requirement.updateOne({ _id: req }, { $push: { versions: { ...version(2, 'Customers pay by card or wallet.'), changeRequestId: cr._id } } });
  expect((await coverage())).toMatchObject({ signedVersion: 2, plannedVersion: 1 });

  sent = [];
  outline = { epics: [], questions: [], stories: [{ action: 'change', ref: 'S1', title: 'Pay by card or wallet', description: 'Both work', why: 'Wallets added' }, { action: 'remove', ref: 'S2', why: 'No more email' }, { action: 'new', title: 'Choose a wallet', description: 'x', epic: 'E1', why: 'Wallets added' }] };
  details = () => ({ stories: [{ n: 1, criteria: [crit('Pay an order by credit card works', { was: 'C1' }), crit('a wallet works too')] }, { n: 2, criteria: [crit('the wallet opens')] }] });
  const v = await planned();
  expect(sent[0].user).toContain('<previous_version number="1">');
  expect(sent[0].user).toContain('S1: Pay an order by credit card');
  expect(v.plan.baseVersion).toBe(1);
  expect(v.plan.items.map((i: any) => [i.action, i.issueKey && 'existing', i.criteria.map((c: any) => c.state)])).toEqual([['change', 'existing', ['same', 'new']], ['remove', 'existing', []], ['new', null, ['new']]]);

  const done = await plan('POST', '/create', { items: chosen(v) });
  expect(done.body.data.plan.items.map((i: any) => [i.status, i.error])).toEqual(Array(3).fill(['created', null]));
  const changed = (await Issue.findById(pay!._id).lean())!;
  expect(changed.title).toBe('Pay by card or wallet');
  expect(changed.description).toMatch(/^<p>Edited by Dev<\/p><h3>Changed in REQ-1 version 2<\/h3>.*a wallet works too/s);
  const after = (await RequirementStory.findOne({ issueId: pay!._id }).lean())!;
  expect(after.criteria[0].testCaseId).toBe(before.criteria[0].testCaseId);
  expect(await TestCase.findById(before.criteria[1].testCaseId).lean()).toMatchObject({ status: 'obsolete' });
  expect((await Issue.findById(mail!._id).lean())!.status).toBe('Todo');
  expect(await Comment.findOne({ issue: mail!._id }).lean()).toMatchObject({ body: expect.stringContaining('REQ-1 version 2 no longer asks for this') });
  expect(String((await Issue.findOne({ title: 'Choose a wallet' }).lean())!.parent)).toBe(String(pay!.parent));
  expect(await coverage()).toMatchObject({ plannedVersion: 2, criteria: 3, covered: 3 });
});

it('finished stories are not changed: the difference becomes new work', async () => {
  await plan('POST', '/create', { items: chosen(await planned()) });
  await Issue.updateOne({ title: 'Pay an order by credit card', project: shop }, { $set: { status: 'Done' } });
  outline = { stories: [{ action: 'change', ref: 'S1', title: 'Add wallets' }, { action: 'remove', ref: 'S1' }] };
  const v = await planned();
  expect(v.plan.items).toEqual([expect.objectContaining({ action: 'new', title: 'Add wallets', issueId: null })]);
});

it('goes on where it stopped, without creating anything twice', async () => {
  const v = await planned();
  const real = TestCase.create.bind(TestCase);
  let n = 0;
  const broken = jest.spyOn(TestCase, 'create').mockImplementation(((doc: never) => (++n === 2 ? Promise.reject(new Error('down')) : real(doc))) as never);
  const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  const items = chosen(v, (i) => i.title !== 'Send the order confirmation email');
  expect((await plan('POST', '/create', { items })).body.data.plan.items[1]).toMatchObject({ status: 'failed', issueKey: expect.any(String) });
  expect(await coverage()).toMatchObject({ criteria: 2, covered: 0 });
  broken.mockRestore();
  log.mockRestore();
  expect((await plan('POST', '/create', { items: [items[1]] })).body.data.plan.items[1].status).toBe('created');
  expect([await Issue.countDocuments({ title: 'Pay an order by credit card', project: shop }), await TestCase.countDocuments()]).toEqual([1, 2]);
  expect(await coverage()).toMatchObject({ criteria: 2, covered: 2 });
});

it('writes one story again, and survives criteria that fail', async () => {
  details = () => { throw new Error('down'); };
  const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  const v = await planned();
  log.mockRestore();
  expect(v.plan.items[1]).toMatchObject({ note: expect.stringContaining('could not be written'), criteria: [] });
  details = () => ({ stories: [{ n: 1, title: 'Pay with Visa', description: 'Only Visa', criteria: [crit('Visa works')] }] });
  const again = (await plan('POST', `/items/${v.plan.items[1].id}/regenerate`, { hint: 'Visa only' })).body.data.plan.items;
  expect(again[1]).toMatchObject({ title: 'Pay with Visa', note: null, criteria: [{ then: 'Visa works' }] });
  expect(again[2].note).toContain('could not be written');
  expect(sent.at(-1)!.user).toContain('Visa only');
});

it('questions go to the customer, who answers in the portal', async () => {
  const v = await planned();
  const q = { id: v.plan.questions[0].id, text: 'What should happen when a payment fails?' };
  expect((await plan('POST', '/questions', { questions: [q] })).body.data.plan.questions.map((x: any) => x.sent)).toEqual([true, false]);
  expect((await plan('POST', '/questions', { questions: [q] })).status).toBe(400);
  const seen = (await call('sam', 'GET', '/customer/requirements')).body.data[0];
  expect(seen.comments).toEqual([expect.objectContaining({ body: q.text, fromYou: false, name: null })]);
  expect((await call('sam', 'POST', `/customer/requirements/${req}/comments`, { body: 'Show a message' })).status).toBe(200);
  const r = (await call('priya', 'GET', `/projects/${shop}/requirements/${req}`)).body.data;
  expect(r.comments.map((c: any) => c.customer?.name ?? c.userId.name)).toEqual(['priya', 'Sam']);
  const other = await Requirement.create({ project: new mongoose.Types.ObjectId(), key: 'REQ-1', title: 'x', versions: [version(1, 'x')] });
  expect((await call('sam', 'POST', `/customer/requirements/${other._id}/comments`, { body: 'x' })).status).toBe(404);
});

it('needs a signature and the rights to create everything; a plan is private', async () => {
  const r = await plan('POST', '', undefined, 'ben');
  expect([r.status, r.body.message]).toEqual([403, expect.stringContaining('create test cases')]);
  await planned();
  expect((await plan('GET', '', undefined, 'ben')).body.data).toMatchObject({ plan: null, blocked: expect.any(String) });
  await Requirement.updateOne({ _id: req }, { $push: { versions: version(2, 'new') } });
  expect((await plan('POST', '/create', { items: [{ id: 'x' }] })).status).toBe(409);
  expect((await plan('DELETE')).status).toBe(200);
  await Requirement.updateOne({ _id: req }, { $set: { versions: [version(1, 'x', false)] } });
  expect((await plan('POST')).status).toBe(409);
});

it('estimates: any script, rare words count more, one common word is not enough', () => {
  const f = (key: string, title: string, minutes: number) => ({ id: key, key, title, body: '', projectId: 'p', minutes });
  const work = new Likeness([f('A', 'الدفع ببطاقة الائتمان', 60), f('B', 'Export the report', 120), f('C', 'Export the invoice', 90)]);
  expect(estimateFrom(work, 'الدفع ببطاقة الائتمان الجديدة', '')?.examples.map((e) => e.key)).toEqual(['A']);
  expect(estimateFrom(work, 'Export users', '')).toBeNull();
});
