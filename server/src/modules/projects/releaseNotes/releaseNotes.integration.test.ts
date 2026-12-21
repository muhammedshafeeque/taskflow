/**
 * AUT-118: releasing a version drafts notes for customers, support and the team from what went into it. The right
 * items are listed; nothing internal (an internal label, issue keys, ticket subjects, reporters) reaches the customer
 * notes; publishing shows them in the portal, each customer seeing only what was fixed for them, and tells the
 * reporters of fixed tickets.
 */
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
import { sendCustomerEmail } from '../../../services/email.service';
import { PROJECT_PERMISSIONS, TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';
import { createToken } from '../../apiTokens/apiToken.service';
import { flushAuditLogs } from '../../auditLogs/logAudit';
import { User } from '../../auth/user.model';
import { Role } from '../../roles/role.model';
import { CustomerOrg } from '../../customer-portal/customer-org/customerOrg.model';
import { CustomerProjectMapping } from '../../customer-portal/customer-project-mapping/customerProjectMapping.model';
import { CustomerRequest } from '../../customer-portal/customer-request/customerRequest.model';
import { CustomerRole } from '../../customer-portal/customer-role/customerRole.model';
import { CustomerUser } from '../../customer-portal/customer-user/customerUser.model';
import { Issue } from '../../issues/issue.model';
import { Organization } from '../../organizations/organization.model';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { RequirementStory } from '../../requirements/planning/plan.models';
import { Requirement } from '../../requirements/requirement.models';
import { KbArticle } from '../../service-desk/models/kbArticle.model';
import { ServiceTicket } from '../../service-desk/models/serviceTicket.model';
import { Project } from '../project.model';
import { ProjectMember } from '../projectMember.model';
import { ProjectRisk } from '../statusReports.service';
import { ReleaseNote } from './releaseNotes.models';
import { scrubCustomer } from './releaseNotes.service';

jest.mock('../../../services/email.service', () => new Proxy({}, { get: (t: Record<string, unknown>, name: string) => (name === '__esModule' ? true : ['tfEmailWrap', 'escapeHtml', 'tfCta'].includes(name) ? (s: string) => s : (t[name] ??= jest.fn().mockResolvedValue(undefined))) }));
jest.mock('../../../services/ai.service', () => ({ ...jest.requireActual('../../../services/ai.service'), callModel: jest.fn() }));
jest.mock('../../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

const V = PROJECT_PERMISSIONS.VERSION.VERSION;
const T = TASK_FLOW_PERMISSIONS.TASKFLOW;
let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let org = '';
let projectId = '';
const id: Record<string, string> = {};
const token: Record<string, string> = {};
let sent: Array<{ system: string; user: string }> = [];

async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token[who]}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}
const url = (tail = '') => `/projects/${projectId}/release-notes${tail}`;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/api', apiRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  Object.assign(env, { isClaudeEnabled: true, claudeApiKey: 'k' });
  (callModel as jest.Mock).mockImplementation(async (_cfg, r: { system: string; user: string }) => {
    sent.push(r);
    const customer = r.system.includes("software product's customers");
    // The model misbehaves on purpose: it repeats a key and the internal item's title. Both must be dropped.
    const text = customer
      ? { intro: 'Here is what changed.', whatsNew: [{ text: 'Pay with saved cards in one tap', items: [1] }, { text: 'SHOP-4 Rotate production database credentials', items: [3] }], fixed: [] }
      : { support: 'Customers will see one-tap payments.', internal: 'Two features and a fix; credentials rotated.' };
    return { text: JSON.stringify(text), model: 'm', refused: false, usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 } };
  });
});
afterAll(async () => {
  await flushAuditLogs();
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});

/** dan releases; vic only reads versions; sue also reads tickets. Northwind and Contoso are both customers of Shop. */
beforeEach(async () => {
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  await ReleaseNote.syncIndexes();
  jest.clearAllMocks();
  sent = [];
  const by = new mongoose.Types.ObjectId();
  org = String((await Organization.create({ name: 'Co', slug: 'co', createdBy: by }))._id);
  const [plainRole, support] = await Role.create([
    { name: 'Member', permissions: [T.AI.USE] },
    { name: 'Support lead', permissions: [T.AI.USE, T.SERVICE.TICKET.READ] },
  ]);
  for (const [name, role] of Object.entries({ dan: support, vic: plainRole, sue: support })) {
    const u = await User.create({ email: `${name}@co.test`, name, password: 'Passw0rd!x', mustChangePassword: false, roleId: role._id });
    id[name] = String(u._id);
    await OrganizationMember.create({ organization: org, user: u._id, role: 'org_member', status: 'active' });
    token[name] = (await createToken(id[name], org, { name: 't' })).token;
  }
  projectId = String(
    (await Project.create({
      name: 'Shop', key: 'SHOP', lead: id.dan, taskflowOrganizationId: org,
      statuses: [{ id: 'o', name: 'Open', order: 0 }, { id: 'r', name: 'Released', order: 1 }, { id: 'd', name: 'Done', order: 2, isClosed: true }],
      issueTypes: [{ id: 'st', name: 'Story', order: 0 }, { id: 'bg', name: 'Bug', order: 1 }],
      environments: [{ id: 'stg', name: 'Staging', order: 0 }, { id: 'prod', name: 'Production', order: 1 }],
      releaseRules: [{ environmentId: 'stg', statusName: 'Released' }, { environmentId: 'prod', statusName: 'Done' }],
      versions: [{ id: 'v101', name: '1.0.1', status: 'unreleased', order: 0 }],
    }))._id
  );
  await ProjectMember.create({ project: projectId, user: id.dan, permissions: [V.READ, V.RELEASE, PROJECT_PERMISSIONS.ISSUE.ISSUE.READ] });
  await ProjectMember.create({ project: projectId, user: id.vic, permissions: [V.READ] });
  await ProjectMember.create({ project: projectId, user: id.sue, permissions: [V.READ] });

  for (const name of ['northwind', 'contoso']) {
    const o = await CustomerOrg.create({ name, slug: name, contactEmail: `hi@${name}.test`, taskflowOrganizationId: org, createdBy: by });
    id[name] = String(o._id);
    await CustomerProjectMapping.create({ customerOrgId: o._id, projectId, mappedBy: by });
    const role = await CustomerRole.create({ customerOrgId: o._id, name: 'Viewer', permissions: [] });
    const person = await CustomerUser.create({ customerOrgId: o._id, name: name === 'northwind' ? 'Omar' : 'Cleo', email: `${name === 'northwind' ? 'omar' : 'cleo'}@${name}.test`, password: 'Passw0rd!x', roleId: role._id, status: 'active' });
    id[`${name}User`] = String(person._id);
    token[name] = jwt.sign({ sub: String(person._id), userType: 'customer', type: 'access' }, env.jwtSecret, { expiresIn: '1h' });
  }

  // What went into 1.0.1.
  const story = await Issue.create({ title: 'Saved cards at checkout', key: 'SHOP-1', project: projectId, reporter: id.dan, status: 'Open', type: 'Story', fixVersion: ['v101'] });
  const bug = await Issue.create({ title: 'Checkout error with coupon ACME-77 for Omar', key: 'SHOP-2', project: projectId, reporter: id.dan, status: 'Open', type: 'Bug', fixVersion: ['v101'] });
  await Issue.create({ title: 'Faster order search', key: 'SHOP-3', project: projectId, reporter: id.dan, status: 'Open', type: 'Story', fixVersion: ['v101'], labels: ['migration'] });
  await Issue.create({ title: 'Rotate production database credentials', key: 'SHOP-4', project: projectId, reporter: id.dan, status: 'Open', type: 'Task', fixVersion: ['v101'], labels: ['Internal'] });
  // Not in the release: an open defect is a known issue.
  await Issue.create({ title: 'Invoice PDF misaligned', key: 'SHOP-9', project: projectId, reporter: id.dan, status: 'Open', type: 'Bug' });

  // Omar (Northwind) reported the checkout error through the portal; an internal ticket points at it too.
  const request = await CustomerRequest.create({ customerOrgId: id.northwind, projectId, createdBy: id.northwindUser, type: 'bug', title: 'Checkout error', description: 'Coupon fails' });
  const omarTicket = await ServiceTicket.create({ taskflowOrganizationId: org, subject: 'Checkout error with coupon ACME-77 for Omar', customerOrgId: id.northwind, customerRequestId: request._id, linkedIssueId: bug._id, createdAt: new Date('2026-12-07T09:00:00Z') });
  await ServiceTicket.create({ taskflowOrganizationId: org, subject: 'Monitoring saw checkout 500s', customerVisible: false, linkedIssueId: bug._id, requesterEmail: 'ops@co.test' });
  id.omarTicket = String(omarTicket._id);

  // Northwind signed off the requirement the story delivers.
  const reqDoc = await Requirement.create({ project: projectId, key: 'REQ-1', title: 'One-tap payments', status: 'signed_off', versions: [{ version: 1, content: 'x', signOff: { decision: 'signed', by: { customerOrgId: id.northwind, name: 'Omar' }, at: new Date() } }] });
  await RequirementStory.create({ project: projectId, requirementId: reqDoc._id, issueId: story._id, version: 1 });

  await ProjectRisk.create({ project: projectId, title: 'Payment provider rate limits' });
  await KbArticle.create({ taskflowOrganizationId: org, title: 'Checkout error with coupons', slug: 'coupons', body: 'If your coupon gives an error at checkout…', published: true, authorId: id.dan });
});

async function waitForNote(environmentId: string) {
  for (let i = 0; i < 100; i++) {
    const n = await ReleaseNote.findOne({ project: projectId, environmentId }).lean();
    if (n) return n;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('no release notes drafted');
}

describe('release notes (AUT-118)', () => {
  it('drafts three notes on release, listing the right items and keeping internal things out of the customer notes', async () => {
    const released = await call('dan', 'POST', `/projects/${projectId}/versions/release`, { versionId: 'v101', environmentId: 'prod' });
    expect(released.status).toBe(200);
    const note = await waitForNote('prod');
    expect(note.items.map((i) => i.key)).toEqual(['SHOP-1', 'SHOP-2', 'SHOP-3', 'SHOP-4']);
    expect(note.items.find((i) => i.key === 'SHOP-4')?.internal).toBe(true); // label "Internal" matches "internal"
    expect(note.items.find((i) => i.key === 'SHOP-2')).toMatchObject({ fix: true, tickets: [expect.objectContaining({ customerOrgId: id.northwind }), expect.objectContaining({ customerVisible: false })] });
    expect(note.items.find((i) => i.key === 'SHOP-1')?.requirements).toEqual([expect.objectContaining({ key: 'REQ-1', signedOffBy: id.northwind })]);

    // The model never saw the internal item, keys or tickets when wording customer notes.
    const customerPrompt = sent.find((s) => s.system.includes("software product's customers"))!.user;
    expect(customerPrompt).not.toMatch(/SHOP-\d|Rotate production|Monitoring/);
    // And what it slipped in anyway was dropped; what it left out is still listed.
    expect(note.customer).toContain('Pay with saved cards in one tap');
    expect(note.customer).toContain('Faster order search');
    expect(note.customer).toContain('## Fixed\n\n- A problem customers reported');
    for (const leak of [/SHOP-\d/, /Rotate production/i, /ACME-77/, /Omar/, /Monitoring/]) expect(note.customer).not.toMatch(leak);

    expect(note.support).toContain('Customers will see one-tap payments.');
    expect(note.support).toContain('- Checkout error with coupon ACME-77 for Omar, reported 2026-12-07: fixed in SHOP-2');
    expect(note.support).toContain('(internal ticket)');
    expect(note.support).toContain('- SHOP-9 Invoice PDF misaligned (Open)');
    expect(note.support).toContain('- Checkout error with coupons');
    expect(note.internal).toContain('| SHOP-4 | Rotate production database credentials |');
    expect(note.internal).toContain('- Payment provider rate limits');
    expect(note.internal).toContain('## Migrations\n\n- SHOP-3 Faster order search');
    expect(note.status).toBe('draft');
    // Nothing reaches customers before publishing.
    expect((await call('northwind', 'GET', '/customer/release-notes')).body.data).toEqual([]);
    expect(sendCustomerEmail).not.toHaveBeenCalled();
  });

  it('shows support notes only to people who may read tickets, and checks edits for leaks', async () => {
    const d = await call('dan', 'POST', url('/draft'), { versionId: 'v101', environmentId: 'prod' });
    expect(d.status).toBe(200);
    expect((await call('vic', 'GET', url())).body.data[0].support).toBeNull();
    expect((await call('sue', 'GET', url())).body.data[0].support).toContain('Fixed tickets');
    // vic may read but not draft or publish.
    expect((await call('vic', 'POST', url('/draft'), { versionId: 'v101' })).status).toBe(403);
    const bad = await call('dan', 'PATCH', url(`/${d.body.data.id}`), { customer: '## Fixed\n- SHOP-2 coupon error' });
    expect(bad.status).toBe(400);
    expect((await call('dan', 'PATCH', url(`/${d.body.data.id}`), { customer: 'Saved cards and a checkout fix.' })).status).toBe(200);
  });

  it('publishes to the portal, each customer seeing only their own fixes, and tells the reporter once', async () => {
    const d = (await call('dan', 'POST', url('/draft'), { versionId: 'v101', environmentId: 'prod' })).body.data;
    const pub = await call('dan', 'POST', url(`/${d.id}/publish`), {});
    expect(pub.status).toBe(200);
    expect(pub.body.data.notified).toBe(1);
    const emails = (sendCustomerEmail as jest.Mock).mock.calls;
    expect(emails).toHaveLength(1); // Omar; not the internal ticket's requester
    expect(emails[0][0]).toBe('omar@northwind.test');
    expect(emails[0][2]).toContain('Checkout error with coupon ACME-77 for Omar (you reported it on 2026-12-07)');
    expect(emails[0][2]).not.toContain('Monitoring');

    // The version's notes for production are the published internal notes.
    const project = await Project.findById(projectId).lean();
    expect((project?.versions?.[0].releaseNotesByEnvironment as Record<string, string>).prod).toContain('| SHOP-1 | Saved cards at checkout |');

    const northwind = (await call('northwind', 'GET', '/customer/release-notes')).body.data;
    expect(northwind).toHaveLength(1);
    expect(northwind[0]).toMatchObject({ project: 'Shop', version: '1.0.1' });
    expect(northwind[0].forYou).toEqual({ fixed: [{ subject: 'Checkout error with coupon ACME-77 for Omar', reportedAt: '2026-12-07' }], delivered: [{ key: 'REQ-1', title: 'One-tap payments' }] });
    expect(Object.keys(northwind[0])).not.toEqual(expect.arrayContaining(['support', 'internal', 'items']));
    const contoso = (await call('contoso', 'GET', '/customer/release-notes')).body.data;
    expect(contoso[0].forYou).toEqual({ fixed: [], delivered: [] });
    expect(JSON.stringify(contoso)).not.toMatch(/ACME-77|Omar|Rotate production/);

    // Published notes are not drafted over, and reporters are told only once.
    expect((await call('dan', 'POST', url('/draft'), { versionId: 'v101', environmentId: 'prod' })).status).toBe(409);
    expect((await call('dan', 'POST', url(`/${d.id}/publish`), {})).status).toBe(409);
    expect(sendCustomerEmail).toHaveBeenCalledTimes(1);
  });

  it('does not tell reporters about a release to an earlier environment unless asked', async () => {
    const d = (await call('dan', 'POST', url('/draft'), { versionId: 'v101', environmentId: 'stg' })).body.data;
    expect((await call('dan', 'POST', url(`/${d.id}/publish`), {})).body.data.notified).toBe(0);
    expect(sendCustomerEmail).not.toHaveBeenCalled();
  });

  it('drafts plain notes from the records when AI is off', async () => {
    Object.assign(env, { isClaudeEnabled: false });
    try {
      const d = (await call('dan', 'POST', url('/draft'), { versionId: 'v101', internalLabels: 'internal, ops' })).body.data;
      expect(d.usedAi).toBe(false);
      expect(d.customer).toContain("## What's new\n\n- Saved cards at checkout\n- Faster order search");
      expect(d.customer).not.toMatch(/Rotate production/);
      expect(d.environmentId).toBeNull();
      expect(d.internalLabels).toEqual(['internal', 'ops']);
    } finally {
      Object.assign(env, { isClaudeEnabled: true });
    }
  });

  it('drops customer-note lines that name keys, internal items, tickets or reporters', () => {
    const items = [{ issueId: '1', key: 'A-1', title: 'Secret thing', type: 'Task', status: '', labels: ['internal'], fix: false, internal: true, tickets: [{ id: 't', subject: 'My order broke', customerOrgId: null, customerVisible: true, reportedAt: '2026-12-01', requesterName: 'Zed Zulu' }], requirements: [] }];
    expect(scrubCustomer('- Good change\n- A-1 thing\n- the secret thing\n- my order broke\n- thanks Zed Zulu', items)).toEqual({ text: '- Good change', removed: 4 });
  });
});
