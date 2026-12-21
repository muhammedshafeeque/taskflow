/**
 * AUT-114: the sales copilot. On seeded history the learned score ranks won-like leads higher with readable reasons,
 * risky deals show alerts with fixes and one-click follow-ups, and a proposal drafted from discovery notes becomes a
 * quotation. Everything stays inside the person's CRM reach.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../../../config/env';
import { errorHandler } from '../../../middleware/errorHandler';
import { callModel } from '../../../services/ai.service';
import { TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';
import { createToken } from '../../apiTokens/apiToken.service';
import { flushAuditLogs } from '../../auditLogs/logAudit';
import { User } from '../../auth/user.model';
import { Organization } from '../../organizations/organization.model';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { Role } from '../../roles/role.model';
import { AiActivity } from '../../ai/layer/ai.models';
import { crmRoutes } from '../crm.routes';
import { CrmAccount } from '../models/crmAccount.model';
import { CrmActivity } from '../models/crmActivity.model';
import { CrmDeal } from '../models/crmDeal.model';
import { CrmLead } from '../models/crmLead.model';
import { CrmQuote } from '../models/crmQuote.model';
import { ensureDefaultPipeline } from '../pipelines/pipelines.service';
import { publicQuoteRoutes, quoteResponseToken } from '../quotes/customerQuotes';
import { CrmCopilotStat } from './copilot.service';
import { retrainAllLeadScores } from './leadScore.service';

jest.mock('../../../services/ai.service', () => ({ ...jest.requireActual('../../../services/ai.service'), callModel: jest.fn() }));
jest.mock('../../../services/email.service', () => new Proxy({}, { get: (_t, name) => (name === '__esModule' ? true : name === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.mock('../../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const T = TASK_FLOW_PERMISSIONS.TASKFLOW;
const C = T.CRM;
const SALES = [
  C.LEAD.LIST, C.LEAD.READ, C.LEAD.CREATE, C.LEAD.UPDATE, C.DEAL.LIST, C.DEAL.READ, C.DEAL.CREATE, C.DEAL.UPDATE,
  C.ACTIVITY.LIST, C.ACTIVITY.CREATE, C.QUOTE.LIST, C.QUOTE.READ, C.QUOTE.CREATE, C.REPORT.READ, T.AI.USE,
];
const DAY = 86_400_000;
const ago = (d: number) => new Date(Date.now() - d * DAY);

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let orgOid: mongoose.Types.ObjectId;
const id: Record<string, string> = {};
const token: Record<string, string> = {};
let pipelineId = '';
let stageId = '';
let sent: Array<{ system: string; user: string }> = [];
let aiReply: (system: string) => unknown = () => ({});

async function call(who: string, method: string, path: string, body?: unknown, prefix = '/api/crm') {
  const res = await fetch(`${base}${prefix}${path}`, { method, headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${token[who]}` } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/api/crm', crmRoutes);
  app.use('/api/public/quotes', publicQuoteRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  Object.assign(env, { isClaudeEnabled: true, claudeApiKey: 'k' });
  (callModel as jest.Mock).mockImplementation(async (_cfg, r: { system: string; user: string }) => {
    sent.push(r);
    return { text: JSON.stringify(aiReply(r.system)), model: 'm', refused: false, usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 } };
  });
});
afterAll(async () => {
  await flushAuditLogs();
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  sent = [];
  const [own, all] = await Role.create([
    { name: 'Sales rep', permissions: SALES },
    { name: 'Sales head', permissions: [...SALES, C.SCOPE.ALL, C.SETTINGS.MANAGE] },
  ]);
  const owner = new mongoose.Types.ObjectId();
  const org = await Organization.create({ name: 'Co', slug: 'co', createdBy: owner });
  orgOid = org._id as mongoose.Types.ObjectId;
  for (const [name, role] of [['rita', own], ['otto', own], ['head', all]] as const) {
    const u = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false, roleId: role._id });
    await OrganizationMember.create({ organization: org._id, user: u._id, role: 'org_member', status: 'active' });
    id[name] = String(u._id);
    token[name] = (await createToken(id[name], String(org._id), { name: 't' })).token;
  }
  const pipeline = (await ensureDefaultPipeline(String(org._id))) as unknown as { _id: unknown; stages: Array<{ _id: unknown; order: number }> };
  pipelineId = String(pipeline._id);
  stageId = String([...pipeline.stages].sort((a, b) => a.order - b.order)[1]._id);
});

const newDeal = (extra: Record<string, unknown> = {}) =>
  CrmDeal.create({ taskflowOrganizationId: orgOid, pipelineId, stageId, title: 'Store rollout', value: 40_000, currency: 'USD', probability: 40, status: 'open', ownerId: id.rita, ...extra });

/** 24 closed leads: referral retail leads mostly won, cold logistics leads mostly lost. */
async function seedHistory() {
  const closed = async (n: number, won: boolean, f: Record<string, unknown>) => {
    for (let i = 0; i < n; i += 1) {
      const lead = await CrmLead.create({ taskflowOrganizationId: orgOid, title: `Old ${f.source} ${i} ${won}`, status: won ? 'converted' : 'unqualified', assigneeId: id.head, ...f });
      if (won) await newDeal({ title: `Won ${i}`, status: 'won', leadId: lead._id, ownerId: id.head });
    }
  };
  await closed(9, true, { source: 'referral', industry: 'Retail' });
  await closed(2, false, { source: 'referral', industry: 'Retail' });
  await closed(2, true, { source: 'cold', industry: 'Logistics' });
  await closed(11, false, { source: 'cold', industry: 'Logistics' });
}

describe('learned lead score (AUT-114)', () => {
  it('uses the filled-in fields until there is enough history', async () => {
    const lead = await CrmLead.create({ taskflowOrganizationId: orgOid, title: 'New', status: 'new', source: 'referral', assigneeId: id.rita });
    const r = await call('rita', 'GET', `/leads/${lead._id}/score`);
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ source: 'rules', closed: 0, needed: 20, reasons: [] });
  });

  it('learns from wins and losses, rescores open leads and explains the score', async () => {
    await seedHistory();
    const warm = await CrmLead.create({ taskflowOrganizationId: orgOid, title: 'Warm', status: 'new', source: 'referral', industry: 'retail', assigneeId: id.rita, score: 50 });
    const cold = await CrmLead.create({ taskflowOrganizationId: orgOid, title: 'Cold', status: 'new', source: 'cold', industry: 'logistics', assigneeId: id.rita, score: 50 });

    expect((await call('rita', 'POST', '/copilot/retrain')).status).toBe(403);
    const trained = await call('head', 'POST', '/copilot/retrain');
    expect(trained.status).toBe(200);
    expect(trained.body.data).toMatchObject({ closed: 24, won: 11, usable: true });
    expect(trained.body.data.quality.auc).toBeGreaterThan(0.6);

    const [w, c] = await Promise.all([CrmLead.findById(warm._id).lean(), CrmLead.findById(cold._id).lean()]);
    expect(w!.score!).toBeGreaterThan(c!.score!);

    const why = await call('rita', 'GET', `/leads/${warm._id}/score`);
    expect(why.body.data).toMatchObject({ source: 'learned', score: w!.score, baseRate: expect.any(Number) });
    expect(why.body.data.reasons[0]).toMatchObject({ direction: 'up', text: expect.stringMatching(/^(Leads from referrals|Retail leads) win .*more often than average \(9 of 11 won\)$/) });

    // A new lead is scored by what was learned, not by how many fields are filled.
    const made = await call('rita', 'POST', '/leads', { title: 'Another referral', source: 'referral', industry: 'Retail' });
    expect(made.status).toBe(201);
    expect(made.body.data.score).toBe(w!.score);

    const status = await call('head', 'GET', '/copilot/status');
    expect(status.body.data.score).toMatchObject({ source: 'learned', closed: 24 });
    expect(await retrainAllLeadScores()).toBe(1);
  });

  it("someone else's lead answers 404", async () => {
    const theirs = await CrmLead.create({ taskflowOrganizationId: orgOid, title: 'Theirs', status: 'new', assigneeId: id.otto });
    expect((await call('rita', 'GET', `/leads/${theirs._id}/score`)).status).toBe(404);
  });
});

describe('deal risks and next best action (AUT-114)', () => {
  it('shows alerts with fixes, and an unopened quotation stops being one once the customer opens it', async () => {
    const deal = await newDeal({ createdAt: ago(30) });
    await CrmActivity.create({ taskflowOrganizationId: orgOid, type: 'call', subject: 'Intro call', createdBy: id.rita, relatedType: 'deal', relatedId: deal._id, completedAt: ago(20) });
    const quote = await CrmQuote.create({
      taskflowOrganizationId: orgOid, dealId: deal._id, title: 'Q-1', status: 'sent', createdBy: id.rita, currency: 'USD',
      lineItems: [{ description: 'Build', quantity: 100, unitPrice: 50, billingType: 'hourly', taxRate: 0, discountPercent: 0, amount: 5000 }], subtotal: 5000, total: 5000,
      history: [{ at: ago(21), action: 'sent', message: 'Sent' }],
    });

    const r = await call('rita', 'GET', `/deals/${deal._id}/copilot`);
    expect(r.status).toBe(200);
    const keys = r.body.data.risks.map((x: { key: string }) => x.key);
    expect(keys).toEqual(expect.arrayContaining(['no_contact', 'decision_maker_unknown', 'quote_not_opened']));
    expect(r.body.data.risks.find((x: { key: string }) => x.key === 'quote_not_opened')).toMatchObject({ text: 'Quotation sent 3 weeks ago, not opened', fix: expect.any(String) });
    expect(r.body.data.lastContactDays).toBe(20);
    expect(r.body.data.actions.length).toBeGreaterThan(0);

    const opened = await call('', 'GET', `/${quoteResponseToken(String(quote._id))}`, undefined, '/api/public/quotes');
    expect(opened.status).toBe(200);
    expect((await CrmQuote.findById(quote._id).lean())!.firstViewedAt).toBeTruthy();
    const after = await call('rita', 'GET', `/deals/${deal._id}/copilot`);
    expect(after.body.data.risks.map((x: { key: string }) => x.key)).not.toContain('quote_not_opened');
  });

  it('one click turns an action into a follow-up, and counts it', async () => {
    const deal = await newDeal({ createdAt: ago(30) });
    const r = await call('rita', 'GET', `/deals/${deal._id}/copilot`);
    const action = r.body.data.actions[0];
    const taken = await call('rita', 'POST', `/deals/${deal._id}/copilot/actions/${action.key}`);
    expect(taken.status).toBe(200);
    expect(taken.body.data).toMatchObject({ type: action.followUp.type, subject: action.followUp.subject, relatedType: 'deal', assigneeId: id.rita });
    expect(await CrmActivity.countDocuments({ relatedId: deal._id })).toBe(1);
    expect((await CrmCopilotStat.findOne({ key: action.key }).lean())).toMatchObject({ shown: 1, accepted: 1 });
    expect((await call('rita', 'POST', `/deals/${deal._id}/copilot/actions/nonsense`)).status).toBe(409);
  });

  it("someone else's deal answers 404 for alerts and writing help, before any AI call", async () => {
    const theirs = await newDeal({ ownerId: id.otto });
    expect((await call('rita', 'GET', `/deals/${theirs._id}/copilot`)).status).toBe(404);
    expect((await call('rita', 'POST', `/deals/${theirs._id}/copilot/email`, {})).status).toBe(404);
    expect((await call('rita', 'POST', `/deals/${theirs._id}/copilot/proposal`, { notes: 'x' })).status).toBe(404);
    expect(sent).toHaveLength(0);
  });
});

describe('writing help (AUT-114)', () => {
  it('drafts a follow-up email in the deal context', async () => {
    const deal = await newDeal();
    aiReply = () => ({ subject: 'Next step on the store rollout', body: 'Hi Priya, shall we book the demo for Thursday?' });
    const r = await call('rita', 'POST', `/deals/${deal._id}/copilot/email`, { purpose: 'book a demo' });
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ subject: 'Next step on the store rollout', body: expect.stringContaining('demo'), ai: { id: expect.any(String) } });
    expect(sent[0].user).toContain('Deal: Store rollout');
    expect(sent[0].user).toContain('book a demo');
    expect(await AiActivity.countDocuments({ feature: 'sales_copilot' })).toBe(1);
  });

  it('turns notes into checked field changes and next steps, without saving anything', async () => {
    const deal = await newDeal();
    aiReply = () => ({ summary: '- Budget confirmed', fields: { probability: 70, ownerId: id.otto }, nextSteps: [{ type: 'demo', subject: 'Demo for the CTO', dueInDays: 3 }] });
    const r = await call('rita', 'POST', `/deals/${deal._id}/copilot/notes`, { notes: 'CTO wants a demo. Budget confirmed.' });
    expect(r.status).toBe(200);
    expect(r.body.data.fields).toEqual({ probability: 70 });
    expect(r.body.data.nextSteps).toEqual([{ type: 'demo', subject: 'Demo for the CTO', dueInDays: 3 }]);
    expect((await CrmDeal.findById(deal._id).lean())!.probability).toBe(40);
  });

  it('drafts a proposal from discovery notes and similar won quotations, which becomes a priced draft quotation', async () => {
    const retail = await CrmAccount.create({ taskflowOrganizationId: orgOid, name: 'Old Mall', industry: 'Retail' });
    await CrmQuote.create({
      taskflowOrganizationId: orgOid, accountId: retail._id, title: 'Mall kiosk app', status: 'accepted', createdBy: id.head, currency: 'USD',
      lineItems: [{ description: 'Kiosk app screens', skill: 'React', quantity: 100, unitPrice: 60, billingType: 'hourly', taxRate: 0, discountPercent: 0, amount: 6000 }], subtotal: 6000, total: 6000,
    });
    const deal = await newDeal({ accountId: (await CrmAccount.create({ taskflowOrganizationId: orgOid, name: 'New Mall', industry: 'retail' }))._id });
    aiReply = () => ({
      title: 'Store kiosk app', scope: '## In scope\n- Kiosk screens', timeline: [{ phase: 'Build', weeks: 6 }],
      lineItems: [{ description: 'Kiosk screens', category: 'Frontend', skill: 'React', hours: 120, billingType: 'hourly' }, { description: 'Payment API', skill: 'Node', hours: 40, billingType: 'fixed' }],
      assumptions: ['Designs come from the customer'],
    });
    const r = await call('rita', 'POST', `/deals/${deal._id}/copilot/proposal`, { notes: 'They want kiosk app screens in every store, with card payments.' });
    expect(r.status).toBe(200);
    expect(r.body.data.basedOn).toEqual([{ id: expect.any(String), title: 'Mall kiosk app' }]);
    expect(sent[0].user).toContain('Mall kiosk app');
    expect(r.body.data.lineItems).toHaveLength(2);

    const q = await call('rita', 'POST', `/deals/${deal._id}/copilot/proposal/quote`, r.body.data);
    expect(q.status).toBe(201);
    expect(q.body.data).toMatchObject({ status: 'draft', title: 'Store kiosk app', dealId: String(deal._id) });
    expect(q.body.data.lineItems[0]).toMatchObject({ description: 'Kiosk screens', skill: 'React', billingType: 'hourly', quantity: 120, unitPrice: 60 });
    // No won price for Node yet: left at 0 for the salesperson to set.
    expect(q.body.data.lineItems[1]).toMatchObject({ description: 'Payment API', skill: 'Node', billingType: 'fixed', hours: 40, unitPrice: 0 });
    expect(q.body.data.notes).toContain('Designs come from the customer');
  });
});
