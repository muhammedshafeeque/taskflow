/** AUT-108: a client call becomes work. The AI's reading is scripted; the rest goes through the real REST API. */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../../../config/env';
import { errorHandler } from '../../../middleware/errorHandler';
import { apiRoutes } from '../../../routes';
import { callModel } from '../../../services/ai.service';
import { PROJECT_PERMISSIONS, TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';
import { createToken } from '../../apiTokens/apiToken.service';
import { flushAuditLogs } from '../../auditLogs/logAudit';
import { User } from '../../auth/user.model';
import { CrmAccount } from '../../crm/models/crmAccount.model';
import { CrmActivity } from '../../crm/models/crmActivity.model';
import { CrmDeal } from '../../crm/models/crmDeal.model';
import { CustomerOrg } from '../../customer-portal/customer-org/customerOrg.model';
import { CustomerProjectMapping } from '../../customer-portal/customer-project-mapping/customerProjectMapping.model';
import { DocPage } from '../../docs/models/docPage.model';
import { DocSpace } from '../../docs/models/docSpace.model';
import { Issue } from '../../issues/issue.model';
import { Organization } from '../../organizations/organization.model';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { Project } from '../../projects/project.model';
import { ProjectDecision } from '../../projects/projectDecision.model';
import { ProjectMember } from '../../projects/projectMember.model';
import { ProjectRisk, ProjectStatusReport } from '../../projects/statusReports.service';
import { Role } from '../../roles/role.model';
import { MeetingNotes } from './meetings.models';

jest.mock('../../../services/ai.service', () => ({ ...jest.requireActual('../../../services/ai.service'), callModel: jest.fn() }));
jest.mock('../../../services/email.service', () => new Proxy({}, { get: (_t, n) => (n === '__esModule' ? true : n === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.setTimeout(120_000);

const T = TASK_FLOW_PERMISSIONS.TASKFLOW;
const P = PROJECT_PERMISSIONS;
const WORK = [P.ISSUE.ISSUE.READ, P.ISSUE.ISSUE.CREATE, P.SPRINT.SPRINT.READ];
let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let org = '';
let shop = '';
let deal = '';
let space = '';
const id: Record<string, string> = {};
const token: Record<string, string> = {};

async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token[who]}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}

const NOTES = 'Call with Northwind about the Northwind shop. Present: Priya, Dev, Sam (Northwind).\nDev will check the payment API by Friday.\nSam asked for a quote for the app, Priya sends it Monday.\nWe go live on 1 February. Risk: the payment provider may be late.';
const item = (kind: string, title: string, more = {}) => ({ kind, title, detail: `${title} in detail`, owner: '', due: null, project: 'SHOP', record: null, confidence: 'high', quote: title, ...more });
const REPLY = {
  title: 'Northwind call', date: '2026-12-16', kind: 'client', attendees: ['Priya', 'Dev', 'Sam'], summary: 'Planned the launch <b>together</b>.', recap: 'Thank you for the call. We go live on 1 February.',
  items: [
    item('issue', 'Check the payment API', { owner: 'Dev', due: '2026-12-18', type: 'Task', sprint: null }),
    item('follow_up', 'Send the app quote', { owner: 'Priya', due: '2026-12-21', record: 'R1' }),
    item('decision', 'Go live on 1 February', { owner: 'Sam' }),
    item('risk', 'Payment provider may be late', { probability: 4, impact: 9 }),
    item('nonsense', 'Ignored'),
  ],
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
  process.env.MCP_LOOPBACK_URL = `${base}/api`;
  process.env.AI_REQUESTS_PER_MINUTE = '100';
  Object.assign(env, { isClaudeEnabled: true, claudeApiKey: 'test' });

  org = String((await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() }))._id);
  const person = async (key: string, name: string, permissions: string[]) => {
    const role = await Role.create({ name: key, permissions });
    const u = await User.create({ name, email: `${key}@demo.test`, password: 'x'.repeat(20), roleId: role._id, mustChangePassword: false });
    id[key] = String(u._id);
    await OrganizationMember.create({ organization: org, user: u._id, role: 'org_member', status: 'active' });
    token[key] = (await createToken(id[key], org, { name: 't' })).token;
  };
  await person('priya', 'Priya Menon', [T.AI.USE, T.CRM.DEAL.LIST, T.CRM.DEAL.READ, T.CRM.SCOPE.ALL, T.CRM.ACTIVITY.CREATE]);
  await person('dev', 'Dev Kumar', [T.AI.USE]);
  await person('other', 'Dev Shah', [T.AI.USE]);
  const account = await CrmAccount.create({ taskflowOrganizationId: org, name: 'Northwind', createdBy: id.priya });
  shop = String((await Project.create({ name: 'Northwind shop', key: 'SHOP', lead: id.priya, taskflowOrganizationId: org, crmAccountId: account._id }))._id);
  await Project.create({ name: 'Secret plan', key: 'SECRET', lead: id.other, taskflowOrganizationId: org });
  await ProjectMember.create({ project: shop, user: id.priya, permissions: [...WORK, P.RISK.RISK.MANAGE, P.RISK.RISK.READ, P.STATUS_REPORT.STATUS_REPORT.MANAGE] });
  await ProjectMember.create({ project: shop, user: id.dev, permissions: [P.ISSUE.ISSUE.READ] });
  deal = String((await CrmDeal.create({ taskflowOrganizationId: org, title: 'Northwind app', value: 1, currency: 'USD', pipelineId: new mongoose.Types.ObjectId(), stageId: new mongoose.Types.ObjectId(), ownerId: id.priya, accountId: account._id }))._id);
  const customer = await CustomerOrg.create({ name: 'Northwind', slug: 'nw', contactEmail: 'c@demo.test', taskflowOrganizationId: org, createdBy: id.priya });
  await CustomerProjectMapping.create({ customerOrgId: customer._id, projectId: shop, status: 'active', mappedBy: id.priya } as never);
  space = String((await DocSpace.create({ taskflowOrganizationId: org, key: 'SHOPDOCS', name: 'Shop docs', projectIds: [shop], audience: 'project', audienceRole: 'viewer', members: [{ user: id.priya, role: 'editor' }], createdBy: id.priya }))._id);
  (callModel as jest.Mock).mockResolvedValue({ text: JSON.stringify(REPLY), model: 'm', refused: false, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } });
});
afterAll(async () => {
  await new Promise((r) => setTimeout(r, 300));
  await flushAuditLogs();
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});

it('proposes work with owners, creates only what is ticked, once, and links it from the page', async () => {
  const r = await call('priya', 'POST', '/ai/meetings', { notes: NOTES, context: { type: 'deal', id: deal } });
  expect([r.status, r.body.message]).toEqual([201, undefined]);
  const m = r.body.data;
  const by = Object.fromEntries(m.items.map((i: any) => [i.kind, i]));
  expect(Object.keys(by)).toEqual(['issue', 'follow_up', 'decision', 'risk', 'doc', 'recap']);
  // Two people are called Dev; the one on the project is meant.
  expect(by.issue).toMatchObject({ personId: id.dev, projectId: shop, dueDate: '2026-12-18', blocked: null });
  expect(by.follow_up).toMatchObject({ personId: id.priya, recordType: 'deal', recordId: deal, dueDate: '2026-12-21', blocked: null });
  expect(by.risk).toMatchObject({ probability: 4, impact: 5 });
  expect(by.doc).toMatchObject({ spaceId: space, blocked: null });
  const told = (callModel as jest.Mock).mock.calls[0][1].user as string;
  expect(told).toContain('SHOP: Northwind shop');
  expect(told).not.toContain('Secret');
  // Nothing exists yet, and the notes themselves are not kept.
  expect(await Promise.all([Issue.countDocuments(), CrmActivity.countDocuments(), ProjectDecision.countDocuments(), ProjectRisk.countDocuments(), DocPage.countDocuments(), ProjectStatusReport.countDocuments()])).toEqual([0, 0, 0, 0, 0, 0]);
  expect(JSON.stringify(await MeetingNotes.find().lean())).not.toContain('Sam asked for a quote');

  const create = (items: unknown[]) => call('priya', 'POST', `/ai/meetings/${m.id}/create`, { items });
  const twice = await Promise.all([1, 2].map(() => create([{ id: by.doc.id }, { id: by.issue.id, title: 'Check the payment API first' }, { id: by.follow_up.id }])));
  expect(twice.map((x) => x.status)).toEqual([200, 200]);
  const issues = await Issue.find().lean();
  expect(issues).toHaveLength(1);
  expect(issues[0]).toMatchObject({ title: 'Check the payment API first' });
  expect(String(issues[0].assignee)).toBe(id.dev);
  expect(issues[0].dueDate!.toISOString().slice(0, 10)).toBe('2026-12-18');
  const follow = await CrmActivity.find().lean();
  expect(follow.map((f) => [f.type, String(f.assigneeId), String(f.relatedId)])).toEqual([['follow_up', id.priya, deal]]);

  const after = await create([{ id: by.decision.id }, { id: by.risk.id }]);
  expect(after.body.data.items.map((i: any) => i.status)).toEqual(['created', 'created', 'created', 'created', 'created', 'proposed']);
  expect(await ProjectDecision.findOne().lean()).toMatchObject({ title: 'Go live on 1 February', decidedBy: 'Sam', decidedOn: '2026-12-16' });
  const [page] = await DocPage.find().lean();
  expect(page.content).toContain(`/issues/${issues[0].key}`);
  expect(page.content).toContain('Go live on 1 February');
  expect(page.content).toContain('&lt;b&gt;');
  expect(page.issueIds.map(String)).toEqual([String(issues[0]._id)]);
  expect(await ProjectStatusReport.countDocuments()).toBe(0);
  const sent = await create([{ id: by.recap.id }]);
  expect(sent.body.data.items[5].result.label).toMatch(/nobody was emailed/);
  expect(await ProjectStatusReport.findOne().lean()).toMatchObject({ kind: 'recap', shareWithCustomer: true });
  expect((await ProjectStatusReport.findOne().lean())!.metrics).toBeUndefined();
});

it('warns about the same open issue, says who is needed, and keeps notes private', async () => {
  const r = await call('dev', 'POST', '/ai/meetings', { notes: NOTES, context: { type: 'project', id: shop } });
  const by = Object.fromEntries(r.body.data.items.map((i: any) => [i.kind, i]));
  expect(by.issue.duplicates).toHaveLength(1);
  for (const kind of ['issue', 'follow_up', 'decision', 'risk', 'doc', 'recap']) expect(by[kind].blocked.why).toMatch(/Needs someone with access|Choose/);
  expect(by.issue.blocked).toMatchObject({ access: true });
  expect(by.issue.blocked.why).toContain('Priya Menon');
  // Trying anyway is refused by the API itself.
  const tried = await call('dev', 'POST', `/ai/meetings/${r.body.data.id}/create`, { items: [{ id: by.issue.id }] });
  expect(tried.body.data.items[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('Needs someone with access') });
  expect(await Issue.countDocuments()).toBe(1);
  expect((await call('priya', 'GET', `/ai/meetings/${r.body.data.id}`)).status).toBe(404);
  expect((await call('dev', 'POST', '/ai/meetings', { notes: NOTES, context: { type: 'deal', id: deal } })).status).toBe(404);
  expect((await call('dev', 'POST', '/ai/meetings', { notes: 'short' })).status).toBe(400);
});
