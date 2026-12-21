/** AUT-112 on the office script: Omar of Northwind has a checkout problem, Leo wrote the article, Lia works the desk. */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../../../config/env';
import { errorHandler } from '../../../middleware/errorHandler';
import { apiRoutes } from '../../../routes';
import { claude } from '../../../services/ai.service';
import { AiActivity, AiSettings, AiUsage } from '../../ai/layer/ai.models';
import { createToken } from '../../apiTokens/apiToken.service';
import { flushAuditLogs } from '../../auditLogs/logAudit';
import { User } from '../../auth/user.model';
import { CrmAccount } from '../../crm/models/crmAccount.model';
import { CustomerOrg } from '../../customer-portal/customer-org/customerOrg.model';
import { CustomerProjectMapping } from '../../customer-portal/customer-project-mapping/customerProjectMapping.model';
import { CustomerRequest } from '../../customer-portal/customer-request/customerRequest.model';
import { CustomerRole } from '../../customer-portal/customer-role/customerRole.model';
import { CustomerUser } from '../../customer-portal/customer-user/customerUser.model';
import { Organization } from '../../organizations/organization.model';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { Project } from '../../projects/project.model';
import { Role } from '../../roles/role.model';
import { ServiceSettings } from '../desk.service';
import { KbArticle } from '../models/kbArticle.model';
import { ServiceTicket } from '../models/serviceTicket.model';
import { createTicket } from '../tickets.service';
import { SupportAnswer, SupportArticleDraft, SupportTriage } from './autopilot.models';
import { autopilotRealtime, flushAutopilot } from './autopilot.realtime';

jest.mock('../../../services/email.service', () => ({ ...jest.requireActual('../../../services/email.service'), sendCustomerEmail: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../webhooks/workspaceEvents', () => ({ ...jest.requireActual('../../webhooks/workspaceEvents'), emitWorkspaceEvent: jest.fn(), emitIssueEvent: jest.fn() }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let org = '';
const id: Record<string, string> = {};
const token: Record<string, string> = {};
let sent: string[] = [];
let reply: () => unknown = () => ({});

async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token[who]}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}
const turnOn = (...keys: string[]) => AiSettings.updateOne({ taskflowOrganizationId: org }, { $set: { features: Object.fromEntries(keys.map((k) => [k, { enabled: true }])) } }, { upsert: true });
const CHECKOUT = { title: 'Checkout shows error 500', description: 'Customers get a 500 page when they pay. Mail me at omar@northwind.test' };
const ticket = async (extra: Record<string, unknown> = {}) => {
  const t = await createTicket(org, { subject: CHECKOUT.title, description: CHECKOUT.description, accountId: id.account, ...extra }, id.lia);
  await flushAutopilot();
  return String(t._id);
};
const view = async (ticketId: string) => (await call('leo', 'GET', `/service/tickets/${ticketId}/autopilot`)).body.data;
const TRIAGE = {
  kind: 'defect', sentiment: 'angry', priority: 'urgent', queue: 'dev', project: 'NW', level: 'L2',
  why: { priority: 'They cannot sell', level: 'Needs a look at the server' }, duplicates: [{ ref: 'T1', why: 'Same 500 page' }, { ref: 'T9' }], defect: { title: 'Checkout returns 500', description: 'Pay, see 500' },
};

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/api', apiRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  jest.spyOn(claude({ provider: 'claude', apiKey: 'k', model: '' }).beta.messages, 'create').mockImplementation((async (body: any) => {
    sent.push(JSON.stringify([body.system, body.messages]));
    return { model: body.model, stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(reply()) }], usage: { input_tokens: 100, output_tokens: 10 } };
  }) as never);
});
afterAll(async () => {
  await flushAutopilot();
  await flushAuditLogs();
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  await flushAutopilot();
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  await Promise.all([SupportTriage, SupportArticleDraft, AiUsage].map((m) => (m as mongoose.Model<any>).syncIndexes()));
  Object.assign(env, { isClaudeEnabled: true, claudeApiKey: 'k', claudeModel: 'claude-opus-5-5', isOpenaiEnabled: false, isGroqEnabled: false, isMistralEnabled: false });
  autopilotRealtime.on = true;
  sent = [];
  reply = () => ({});
  const by = new mongoose.Types.ObjectId();
  org = String((await Organization.create({ name: 'Co', slug: 'co', createdBy: by }))._id);
  const desk = ['list', 'read', 'create', 'update'].map((a) => `taskflow.service.ticket.${a}`).concat('taskflow.ai.use');
  for (const [name, permissions] of Object.entries({ lia: desk, leo: [...desk, 'taskflow.service.kb.create', 'taskflow.service.kb.list', 'taskflow.service.settings.manage'] })) {
    const role = await Role.create({ name, permissions });
    const u = await User.create({ email: `${name}@co.test`, name, password: 'x'.repeat(20), mustChangePassword: false, roleId: role._id });
    id[name] = String(u._id);
    await OrganizationMember.create({ organization: org, user: u._id, role: 'org_member', status: 'active' });
    token[name] = (await createToken(id[name], org, { name: 't' })).token;
  }
  for (const name of ['northwind', 'acme']) {
    const o = await CustomerOrg.create({ name, slug: name, contactEmail: `hi@${name}.test`, taskflowOrganizationId: org, createdBy: by });
    id[name] = String(o._id);
    const role = await CustomerRole.create({ customerOrgId: o._id, name, permissions: ['requests:create', 'requests:view_own', 'requests:view_all'] });
    const who = name === 'northwind' ? 'omar' : 'anna';
    const cu = await CustomerUser.create({ customerOrgId: o._id, name: who, email: `${who}@${name}.test`, password: 'Passw0rd!x', roleId: role._id, status: 'active' });
    id[who] = String(cu._id);
    token[who] = jwt.sign({ sub: id[who], userType: 'customer', type: 'access' }, env.jwtSecret, { expiresIn: '1h' });
  }
  id.account = String((await CrmAccount.create({ taskflowOrganizationId: org, name: 'Northwind', customerOrgId: id.northwind }))._id);
  id.acmeAccount = String((await CrmAccount.create({ taskflowOrganizationId: org, name: 'Acme', customerOrgId: id.acme }))._id);
  const [nw] = await Project.create([{ name: 'Northwind shop', key: 'NW', lead: id.leo, taskflowOrganizationId: org, crmAccountId: id.account }, { name: 'Acme app', key: 'ACME', lead: id.leo, taskflowOrganizationId: org }]);
  id.nw = String(nw._id);
  await CustomerProjectMapping.create({ customerOrgId: id.northwind, projectId: nw._id, mappedBy: by });
  await KbArticle.create([
    { taskflowOrganizationId: org, title: 'Checkout error 500', slug: 'a', body: '<p>The checkout cache is old. Fixed in 1.0.1. Clear the cache.</p>', published: true, authorId: id.leo },
    { taskflowOrganizationId: org, title: 'Checkout error 500 internal runbook', slug: 'b', body: 'SECRET-RUNBOOK checkout', published: false, authorId: id.leo },
  ]);
  await ServiceSettings.create({ taskflowOrganizationId: org, escalation: { levels: [{ key: 'L1', name: 'First' }, { key: 'L2', name: 'Second' }] } });
});

describe('answers in the portal', () => {
  const ask = (who = 'omar', extra = {}) => call(who, 'POST', '/customer/kb/answer', { ...CHECKOUT, ...extra });

  it('is off until an admin turns it on', async () => {
    expect((await ask()).body.data).toBeNull();
    expect(sent).toHaveLength(0);
  });

  it('answers from published articles and own tickets only, and counts what came of it', async () => {
    await turnOn('support_answer');
    const solved = { status: 'resolved', resolvedAt: new Date(), taskflowOrganizationId: org, description: 'checkout 500' };
    await ServiceTicket.create([
      { ...solved, subject: 'Checkout error earlier', accountId: id.account, comments: [{ body: 'Cleared the cache for you', internal: false }, { body: 'INTERNAL-NOTE', internal: true }] },
      { ...solved, subject: 'Checkout error at ACME-ONLY', accountId: id.acmeAccount, comments: [{ body: 'ok', internal: false }] },
    ]);
    reply = () => ({ answered: true, answer: 'Clear the cache, or update to 1.0.1.', sources: ['A1', 'A7'] });
    const first = (await ask()).body.data;
    expect(first).toMatchObject({ answer: 'Clear the cache, or update to 1.0.1.', sources: [{ type: 'article', title: 'Checkout error 500' }] });
    expect(sent[0]).toContain('Cleared the cache for you');
    expect(sent[0]).not.toMatch(/SECRET-RUNBOOK|INTERNAL-NOTE|ACME-ONLY|omar@northwind/);
    // Typing on is the same form.
    expect((await ask('omar', { answerId: first.id })).body.data.id).toBe(first.id);
    expect((await call('anna', 'POST', `/customer/kb/answer/${first.id}/solved`)).status).toBe(404);
    expect((await call('omar', 'POST', `/customer/kb/answer/${first.id}/solved`)).status).toBe(200);

    const second = (await ask()).body.data;
    const made = await call('omar', 'POST', '/customer/requests', { ...CHECKOUT, projectId: id.nw, type: 'bug', answerId: second.id });
    expect(made.status).toBe(201);
    expect((await SupportAnswer.findById(second.id).lean())).toMatchObject({ status: 'raised' });
    expect((await call('lia', 'GET', '/service/autopilot/metrics')).body.data.answers).toEqual({ shown: 2, solved: 1, raised: 1, left: 0, rate: 50 });
    expect((await AiActivity.find().sort({ createdAt: 1 }).lean()).map((a) => [a.service, a.userId])).toEqual(Array(3).fill(['Customer in the portal', null]));
    // The agent sees what the customer was told.
    const t = await ServiceTicket.create({ taskflowOrganizationId: org, subject: 'x', customerRequestId: made.body.data.request._id });
    expect((await view(String(t._id))).seenAnswer.answer).toMatch(/Clear the cache/);
  });

  it('says nothing without a real source, and never blocks the form', async () => {
    await turnOn('support_answer');
    reply = () => ({ answered: true, answer: 'Sure!', sources: [] });
    expect((await ask()).body.data).toBeNull();
    reply = () => { throw new Error('down'); };
    const err = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await ask()).toMatchObject({ status: 200, body: { data: null } });
    err.mockRestore();
    expect((await call('omar', 'POST', '/customer/kb/answer', { title: 'Parking permit question' })).body.data).toBeNull();
    expect(sent).toHaveLength(2); // nothing matched the last one, so no call
  });
});

describe('triage', () => {
  it('does nothing while it is off', async () => {
    const t = await ticket();
    expect((await view(t)).triage).toBeNull();
    expect((await call('lia', 'POST', `/service/tickets/${t}/triage`)).status).toBe(403);
  });

  it('suggests, finds the duplicate, and follows what people do', async () => {
    const old = await ticket();
    await turnOn('support_triage');
    reply = () => TRIAGE;
    const t = await ticket();
    const { triage } = await view(t);
    expect(triage).toMatchObject({ status: 'done', kind: 'defect', sentiment: 'angry', defect: { title: 'Checkout returns 500' }, duplicates: [{ id: old, sameCustomer: true, why: 'Same 500 page' }] });
    expect(triage.suggestions.map((s: any) => [s.field, s.label, s.state])).toEqual([['priority', 'urgent', 'open'], ['queue', 'dev', 'open'], ['project', 'NW · Northwind shop', 'open'], ['level', 'L2 · Second', 'open']]);
    expect(await ServiceTicket.findById(t).lean()).toMatchObject({ priority: 'medium', queue: 'general', supportLevel: 'L1' });
    expect(sent.at(-1)).not.toMatch(/omar@northwind|ACME/);

    const decide = (field: string, accept: boolean) => call('lia', 'POST', `/service/tickets/${t}/triage/decide`, { field, accept });
    for (const f of ['priority', 'project', 'level']) expect([f, (await decide(f, true)).status]).toEqual([f, 200]);
    expect((await decide('priority', true)).status).toBe(409);
    await call('lia', 'PATCH', `/service/tickets/${t}`, { queue: 'billing' }); // not what was suggested
    const now = await ServiceTicket.findById(t).lean();
    expect(now).toMatchObject({ priority: 'urgent', queue: 'billing', supportLevel: 'L2' });
    expect(String(now!.projectId)).toBe(id.nw);
    expect(now!.escalations[0]).toMatchObject({ toLevel: 'L2', reason: 'Needs a look at the server', byName: 'lia' });
    const m = (await call('lia', 'GET', '/service/autopilot/metrics')).body.data;
    expect(m.triage).toMatchObject({ tickets: 1, suggested: 4, right: 3, wrong: 1, accuracy: 75 });
    expect(m.compare).toMatchObject({ after: { tickets: 1 }, before: { tickets: 1 } });
    expect(await AiActivity.findOne().lean()).toMatchObject({ service: 'Ticket triage', outcome: 'accepted' });
  });

  it('sets only the fields an admin allows, and ignores what does not exist', async () => {
    await turnOn('support_triage');
    expect((await call('leo', 'PUT', '/service/settings', { autopilot: { autoApply: ['status'] } })).status).toBe(400);
    expect((await call('leo', 'PUT', '/service/settings', { autopilot: { autoApply: ['priority'] } })).body.data.autopilot.autoApply).toEqual(['priority']);
    reply = () => ({ ...TRIAGE, queue: 'nope', project: 'ACME', level: 'L9', duplicates: 'x' });
    const t = await ticket();
    expect(await ServiceTicket.findById(t).lean()).toMatchObject({ priority: 'urgent', queue: 'general', supportLevel: 'L1' });
    expect((await view(t)).triage.suggestions).toEqual([expect.objectContaining({ field: 'priority', state: 'auto' })]);
    // Put right by hand afterwards: it was wrong.
    await call('lia', 'PATCH', `/service/tickets/${t}`, { priority: 'low' });
    expect((await view(t)).triage.suggestions[0].state).toBe('changed');
  });

  it('a failed run is shown and can be repeated; nobody triages another workspace', async () => {
    await turnOn('support_triage');
    reply = () => 'no json object';
    const t = await ticket();
    expect((await view(t)).triage).toMatchObject({ status: 'failed' });
    reply = () => TRIAGE;
    expect((await call('lia', 'POST', `/service/tickets/${t}/triage`)).body.data.triage.status).toBe('done');
    const other = await ServiceTicket.create({ taskflowOrganizationId: new mongoose.Types.ObjectId(), subject: 'Other' });
    expect((await call('lia', 'POST', `/service/tickets/${other._id}/triage`)).status).toBe(404);
    expect((await call('lia', 'GET', `/service/tickets/${other._id}/autopilot`)).body.data).toMatchObject({ triage: null, seenAnswer: null });
  });
});

describe('articles from resolved tickets', () => {
  const DRAFT = { useful: true, similar: null, title: 'Invoice <b>PDF</b> is empty', category: 'Billing', problem: 'The PDF is empty. Mail omar@northwind.test', cause: '', steps: ['Open Billing', 'Press Rebuild'] };
  const resolve = async (t: string) => {
    await call('lia', 'POST', `/service/tickets/${t}/comments`, { body: 'Rebuilt the PDF', internal: true });
    await call('lia', 'PATCH', `/service/tickets/${t}`, { status: 'resolved' });
    await flushAutopilot();
  };

  it('drafts on request; customers see it only after someone with the right publishes it', async () => {
    const t = await ticket({ subject: 'Invoice PDF empty' });
    expect((await call('leo', 'POST', `/service/tickets/${t}/article-draft`)).status).toBe(409);
    await resolve(t);
    expect((await view(t)).article).toBeNull(); // not by itself unless chosen
    reply = () => DRAFT;
    expect((await call('lia', 'POST', `/service/tickets/${t}/article-draft`)).status).toBe(403);
    const { article } = (await call('leo', 'POST', `/service/tickets/${t}/article-draft`)).body.data;
    expect(article).toMatchObject({ status: 'waiting', steps: DRAFT.steps });
    expect(article.problem).not.toContain('omar@');
    expect((await call('lia', 'GET', `/service/tickets/${t}/autopilot`)).body.data.article).toBeNull();
    expect(await KbArticle.countDocuments({ published: true })).toBe(1);
    const publish = () => call('leo', 'POST', `/service/article-drafts/${article.id}/publish`, { ...article, problem: 'The PDF is empty.' });
    expect((await Promise.all([publish(), publish()])).map((r) => r.status).sort()).toEqual([200, 409]);
    const made = await KbArticle.find({ category: 'Billing' }).lean();
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({ published: true, title: DRAFT.title });
    expect(made[0].body).toContain('<li>Press Rebuild</li>');
    expect(await AiActivity.findOne({ feature: 'kb_draft' }).lean()).toMatchObject({ outcome: 'edited' });
    expect((await call('leo', 'GET', '/service/autopilot/metrics')).body.data.articles).toEqual({ drafted: 1, published: 1, waiting: 0 });
  });

  it('drafts by itself when chosen, and leaves out what an article already says', async () => {
    await call('leo', 'PUT', '/service/settings', { autopilot: { draftArticles: true } });
    reply = () => DRAFT;
    await resolve(await ticket({ subject: 'Invoice PDF empty' }));
    expect((await call('leo', 'GET', '/service/article-drafts')).body.data).toEqual([expect.objectContaining({ ticket: 'Invoice PDF empty', category: 'Billing' })]);
    reply = () => ({ ...DRAFT, similar: 'A1' });
    const t = await ticket();
    await resolve(t);
    expect((await view(t)).article).toMatchObject({ status: 'skipped', similar: 'Checkout error 500' });
    const [d] = (await call('leo', 'GET', '/service/article-drafts')).body.data;
    expect((await call('leo', 'POST', `/service/article-drafts/${d.id}/dismiss`)).status).toBe(200);
    expect((await call('leo', 'GET', '/service/article-drafts')).body.data).toEqual([]);
  });
});
it('requests keep working without an answer', async () => {
  await call('omar', 'POST', '/customer/requests', { ...CHECKOUT, projectId: id.nw, type: 'bug' });
  expect(await CustomerRequest.countDocuments()).toBe(1);
});
