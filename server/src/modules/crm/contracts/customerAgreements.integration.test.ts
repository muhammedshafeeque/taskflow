/**
 * AUT-141: the customer portal's "My agreements". Omar (Acme, with contracts:view) sees Acme's active retainer
 * with hours left this period and the periods before, its SLA targets, renewal and notice dates, the signed
 * copy and the sent invoices, never drafts, internal notes or other customers' contracts. Asking for a renewal
 * needs contracts:request and becomes a CRM task for the account manager.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../../../config/env';
import { errorHandler } from '../../../middleware/errorHandler';
import { customerContractRoutes } from './customerContracts.routes';
import { Organization } from '../../organizations/organization.model';
import { CustomerOrg } from '../../customer-portal/customer-org/customerOrg.model';
import { CustomerRole } from '../../customer-portal/customer-role/customerRole.model';
import { CustomerUser } from '../../customer-portal/customer-user/customerUser.model';
import { Project } from '../../projects/project.model';
import { Issue } from '../../issues/issue.model';
import { WorkLog } from '../../workLogs/workLog.model';
import { SlaPolicy } from '../../service-desk/models/slaPolicy.model';
import { BillingInvoice } from '../../billing/models/billingInvoice.model';
import { CrmAccount } from '../models/crmAccount.model';
import { CrmActivity } from '../models/crmActivity.model';
import { CrmContract } from '../models/crmContract.model';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { flushAuditLogs } from '../../auditLogs/logAudit';
import { notifyUser } from '../../notifications/notificationDispatch.service';
import { currentPeriod } from './contractHours';

jest.mock('../../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
const ids: Record<string, string> = {};
const tokens: Record<string, string> = {};

type Res = { status: number; body: { success?: boolean; message?: string; data?: any } };
async function call(who: string, method: string, path: string, body?: unknown): Promise<Res> {
  const res = await fetch(`${base}/api/customer/contracts${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens[who]}` },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Res['body'] };
}

const now = new Date();
const monthStart = (back: number) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1));

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/api/customer/contracts', customerContractRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const owner = new mongoose.Types.ObjectId();
  const manager = new mongoose.Types.ObjectId();
  ids.manager = String(manager);
  const org = await Organization.create({ name: 'Northwind Studio', slug: 'aut141', createdBy: owner });
  const [acme, globex] = await CustomerOrg.create([
    { name: 'Acme', slug: 'acme141', contactEmail: 'ops@acme.test', createdBy: owner, taskflowOrganizationId: org._id },
    { name: 'Globex', slug: 'globex141', contactEmail: 'ops@globex.test', createdBy: owner, taskflowOrganizationId: org._id },
  ]);
  const [acmeViewer, acmeReader, acmeNone, globexViewer] = await CustomerRole.create([
    { customerOrgId: acme._id, name: 'Contracts', permissions: ['contracts:view', 'contracts:request'] },
    { customerOrgId: acme._id, name: 'Read only', permissions: ['contracts:view'] },
    { customerOrgId: acme._id, name: 'Member', permissions: [] },
    { customerOrgId: globex._id, name: 'Contracts', permissions: ['contracts:view'] },
  ]);
  const people = [
    ['omar', acme._id, acmeViewer._id],
    ['rita', acme._id, acmeReader._id],
    ['lena', acme._id, acmeNone._id],
    ['gus', globex._id, globexViewer._id],
  ] as const;
  for (const [name, orgRef, role] of people) {
    const cu = await CustomerUser.create({ customerOrgId: orgRef, name: name[0].toUpperCase() + name.slice(1), email: `${name}@cust.test`, password: 'Passw0rd!x', roleId: role, status: 'active', mustChangePassword: false });
    ids[name] = String(cu._id);
    tokens[name] = jwt.sign({ sub: String(cu._id), userType: 'customer', type: 'access' }, env.jwtSecret, { expiresIn: '1h' });
  }

  const account = await CrmAccount.create({ taskflowOrganizationId: org._id, name: 'Acme', ownerId: manager });
  ids.account = String(account._id);
  const sla = await SlaPolicy.create({ taskflowOrganizationId: org._id, name: 'Gold', targets: [{ priority: 'urgent', firstResponseMinutes: 30, resolutionMinutes: 240 }] });
  const project = await Project.create({ name: 'Acme support', key: 'ACS', lead: owner, taskflowOrganizationId: org._id });
  const issue = await Issue.create({ title: 'Fixes', reporter: owner, project: project._id });

  const start = monthStart(3);
  const end = new Date(Date.UTC(start.getUTCFullYear() + 1, start.getUTCMonth(), 0));
  const docId = new mongoose.Types.ObjectId();
  const retainer = await CrmContract.create({
    taskflowOrganizationId: org._id,
    customerOrgId: acme._id,
    accountId: account._id,
    projectId: project._id,
    slaPolicyId: sla._id,
    title: 'Acme support retainer',
    kind: 'retainer',
    status: 'active',
    value: 24000,
    currency: 'USD',
    billingCycle: 'monthly',
    startDate: start,
    endDate: end,
    hoursIncluded: 20,
    noticePeriodDays: 30,
    notes: 'INTERNAL: margin is thin, push the uplift',
    documents: [{ _id: docId, version: 1, url: '/api/uploads/acme-signed.pdf', originalName: 'Acme retainer.pdf', mimeType: 'application/pdf', size: 10, sha256: 'abc', source: 'signed_outside', locked: true, uploadedAt: start }],
    currentDocumentId: docId,
    signing: { status: 'signed', via: 'outside', documentId: docId, documentVersion: 1, sha256: 'abc', signatures: [], events: [], completedAt: start },
  });
  ids.retainer = String(retainer._id);
  const draft = await CrmContract.create({ taskflowOrganizationId: org._id, customerOrgId: acme._id, title: 'Acme next phase (draft)', kind: 'msa', status: 'draft', startDate: start, value: 5000 });
  ids.draft = String(draft._id);
  const theirs = await CrmContract.create({ taskflowOrganizationId: org._id, customerOrgId: globex._id, title: 'Globex AMC', kind: 'amc', status: 'active', startDate: start, endDate: end, value: 9000 });
  ids.globex = String(theirs._id);

  // 5 hours this period, 3 in the one before it.
  const period = currentPeriod({ startDate: start, endDate: end, billingCycle: 'monthly' }, now);
  await WorkLog.create({ issue: issue._id, author: owner, minutesSpent: 300, date: now, billable: true });
  await WorkLog.create({ issue: issue._id, author: owner, minutesSpent: 180, date: new Date(period.from.getTime() - 2 * 86400000), billable: true });

  const inv = { taskflowOrganizationId: org._id, accountId: account._id, contractId: retainer._id, currency: 'USD', issueDate: start };
  await BillingInvoice.create([
    { ...inv, number: 'INV-141-1', status: 'paid', total: 2000, amountPaid: 2000 },
    { ...inv, number: 'INV-141-2', status: 'sent', total: 2000, amountPaid: 500, dueDate: now },
    { ...inv, number: 'INV-141-3', status: 'draft', total: 2000 },
  ]);
});

afterAll(async () => {
  await flushAuditLogs();
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('My agreements', () => {
  it('lists only the organisation’s own non-draft contracts, with hours, SLA and key dates', async () => {
    const r = await call('omar', 'GET', '/agreements');
    expect(r.status).toBe(200);
    const list = r.body.data as Array<Record<string, any>>;
    expect(list.map((c) => c._id)).toEqual([ids.retainer]);
    const c = list[0];
    expect(c.status).toBe('active');
    expect(c.signed).toBe(true);
    expect(c.hours).toMatchObject({ included: 20, used: 5, remaining: 15, percentUsed: 25 });
    expect(c.sla).toEqual({ name: 'Gold', targets: [{ priority: 'urgent', firstResponseMinutes: 30, resolutionMinutes: 240 }] });
    expect(c.noticeDeadline).toBeTruthy();
    expect(c.renewalDate).toBeTruthy();
    expect(JSON.stringify(list)).not.toContain('INTERNAL');
  });

  it('shows the signed copy, usage by period and sent invoices with what is left to pay', async () => {
    const r = await call('omar', 'GET', `/agreements/${ids.retainer}`);
    expect(r.status).toBe(200);
    const c = r.body.data;
    expect(c.documents).toEqual([expect.objectContaining({ label: 'Signed agreement', originalName: 'Acme retainer.pdf', version: 1 })]);
    expect(c.hours.history).toHaveLength(4);
    expect(c.hours.history.slice(-2).map((h: { used: number }) => h.used)).toEqual([3, 5]);
    expect(c.invoices.map((i: { number: string }) => i.number).sort()).toEqual(['INV-141-1', 'INV-141-2']);
    expect(c.invoices.find((i: { number: string }) => i.number === 'INV-141-2').balance).toBe(1500);
    const text = JSON.stringify(c);
    for (const hidden of ['INTERNAL', 'notes', 'amendments', 'billingSchedule', 'signatories', 'events']) expect(text).not.toContain(hidden);
  });

  it('hides drafts and other customers’ contracts, and needs contracts:view', async () => {
    expect((await call('omar', 'GET', `/agreements/${ids.draft}`)).status).toBe(404);
    expect((await call('omar', 'GET', `/agreements/${ids.globex}`)).status).toBe(404);
    expect((await call('gus', 'GET', `/agreements/${ids.retainer}`)).status).toBe(404);
    expect((await call('gus', 'GET', '/agreements')).body.data.map((c: { _id: string }) => c._id)).toEqual([ids.globex]);
    expect((await call('lena', 'GET', '/agreements')).status).toBe(403);
  });

  it('turns a renewal request into a CRM task for the account manager, once', async () => {
    expect((await call('rita', 'POST', `/agreements/${ids.retainer}/request`, { type: 'renewal' })).status).toBe(403);
    expect((await call('omar', 'POST', `/agreements/${ids.retainer}/request`, { type: 'upgrade' })).status).toBe(400);
    expect((await call('omar', 'POST', `/agreements/${ids.retainer}/request`, { type: 'change', message: '' })).status).toBe(400);

    const r = await call('omar', 'POST', `/agreements/${ids.retainer}/request`, { type: 'renewal', message: 'Same terms please' });
    expect(r.status).toBe(201);
    const task = await CrmActivity.findById(r.body.data.activityId).lean();
    expect(task).toMatchObject({ type: 'task', relatedType: 'account', subject: 'Renewal requested in the portal: Acme support retainer' });
    expect(String(task!.relatedId)).toBe(ids.account);
    expect(String(task!.assigneeId)).toBe(ids.manager);
    expect(task!.body).toContain('Same terms please');
    expect(notifyUser).toHaveBeenCalledWith(expect.objectContaining({ userId: ids.manager, link: `/contracts/${ids.retainer}` }));

    expect((await call('omar', 'POST', `/agreements/${ids.retainer}/request`, { type: 'renewal' })).status).toBe(429);
    expect((await call('omar', 'POST', `/agreements/${ids.globex}/request`, { type: 'renewal' })).status).toBe(404);
  });

  it('sends a request with no account manager to the workspace admins, with the customer as the requester (AUT-303)', async () => {
    const org = (await CrmContract.findById(ids.retainer).lean())!.taskflowOrganizationId;
    const admin = new mongoose.Types.ObjectId();
    await OrganizationMember.create({ organization: org, user: admin, role: 'org_admin', status: 'active' });
    const plainAccount = await CrmAccount.create({ taskflowOrganizationId: org, name: 'Acme branch' });
    const acmeOrg = (await CrmContract.findById(ids.retainer).lean())!.customerOrgId;
    const orphan = await CrmContract.create({ taskflowOrganizationId: org, customerOrgId: acmeOrg, accountId: plainAccount._id, title: 'Acme branch AMC', kind: 'amc', status: 'active', startDate: new Date(), endDate: new Date(Date.now() + 200 * 86400000), value: 4000, currency: 'USD' });
    (notifyUser as jest.Mock).mockClear();
    const r = await call('omar', 'POST', `/agreements/${String(orphan._id)}/request`, { type: 'change', message: 'Add a second site please' });
    expect(r.status).toBe(201);
    const task = await CrmActivity.findById(r.body.data.activityId).lean();
    expect(String(task!.assigneeId)).toBe(String(admin));
    expect(String(task!.createdBy)).toBe(String(admin));
    expect(task!.requestedByCustomer).toMatchObject({ name: 'Omar', email: 'omar@cust.test' });
    expect(String(task!.requestedByCustomer!.customerUserId)).toBe(ids.omar);
    expect(notifyUser).toHaveBeenCalledWith(expect.objectContaining({ userId: String(admin) }));
  });
});
