/**
 * AUT-302: contract chain steps limited to contract kinds (legal approves every MSA, AMCs under 10k need no
 * approval), "Submit for approval" before activating, and renewals won through a renewal deal that raise the
 * value going through the chain unless the workspace turns that off.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { errorHandler } from '../../../middleware/errorHandler';
import { contractsRoutes } from '../../contracts/contracts.routes';
import { Role } from '../../roles/role.model';
import { User } from '../../auth/user.model';
import { Organization } from '../../organizations/organization.model';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { createToken } from '../../apiTokens/apiToken.service';
import { CustomerOrg } from '../../customer-portal/customer-org/customerOrg.model';
import { ApprovalPolicy, ApprovalRequest } from '../../approvals/approval.models';
import * as approvals from '../../approvals/approvals.service';
import { flushAuditLogs } from '../../auditLogs/logAudit';
import { TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';
import { CrmAccount } from '../models/crmAccount.model';
import { CrmContract } from '../models/crmContract.model';
import { CrmDeal } from '../models/crmDeal.model';
import { CrmPipeline } from '../models/crmPipeline.model';
import { updateDeal } from '../deals/deals.service';
import { createContract } from './contracts.service';
import { addMonthsUtc, startOfUtcDay } from './contractLifecycle.service';
import { runRenewalDeals } from './contractRenewals.service';
import { updateContractSettings } from './contractSigning.service';

jest.mock('../../../services/email.service', () => new Proxy({}, { get: (_t, name) => (name === '__esModule' ? true : name === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.mock('../../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

const CRM = TASK_FLOW_PERMISSIONS.TASKFLOW.CRM;
const MANAGER = [CRM.CONTRACT.LIST, CRM.CONTRACT.READ, CRM.CONTRACT.CREATE, CRM.CONTRACT.UPDATE, CRM.CONTRACT.DELETE, CRM.SCOPE.ALL];
const DAY = 24 * 60 * 60 * 1000;

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let orgId = '';
let customerOrgId = '';
const ids: Record<string, string> = {};
const tokens: Record<string, string> = {};

type Res = { status: number; body: { success?: boolean; message?: string; data?: any } };
async function call(who: string, method: string, path: string, body?: unknown): Promise<Res> {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens[who]}` },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Res['body'] };
}

const pending = (contractId: string) => ApprovalRequest.findOne({ recordType: 'contract', recordId: contractId, status: 'pending' }).lean();

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/api/contracts', contractsRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const manager = await Role.create({ name: 'Contracts manager', permissions: MANAGER });
  const owner = new mongoose.Types.ObjectId();
  const org = await Organization.create({ name: 'Northwind Studio', slug: 'aut302', createdBy: owner });
  orgId = String(org._id);
  for (const name of ['sam', 'lena', 'fay']) {
    const u = await User.create({ email: `${name}@example.com`, name: name[0].toUpperCase() + name.slice(1), password: 'Passw0rd!x', mustChangePassword: false, roleId: manager._id });
    await OrganizationMember.create({ organization: org._id, user: u._id, role: 'org_member', status: 'active' });
    ids[name] = String(u._id);
    tokens[name] = (await createToken(ids[name], orgId, { name: 't' })).token;
  }
  customerOrgId = String((await CustomerOrg.create({ name: 'Acme', slug: 'acme302', contactEmail: 'ops@acme.test', createdBy: owner, taskflowOrganizationId: org._id }))._id);
  // Saved the way the chain editor saves it, so the kinds are checked and cleaned.
  await approvals.savePolicy(orgId, 'contract', {
    enabled: true,
    steps: [
      { name: 'Legal', kind: 'users', userIds: [ids.lena], aboveAmount: null, kinds: ['MSA '] },
      { name: 'Finance', kind: 'users', userIds: [ids.fay], aboveAmount: 10000, kinds: ['amc'] },
    ],
    fallbackUserIds: [],
  }, { userId: ids.sam });
});

afterAll(async () => {
  await flushAuditLogs();
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongo?.stop();
});

async function draft(title: string, kind: string, value: number) {
  const r = await call('sam', 'POST', '/contracts', { title, kind, customerOrgId, startDate: '2027-01-01', endDate: '2027-12-31', value, currency: 'USD' });
  expect(r.status).toBe(201);
  return String(r.body.data._id);
}

describe('chain steps by contract kind (AUT-302)', () => {
  it('keeps the kinds a step is limited to', async () => {
    const policy = await ApprovalPolicy.findOne({ taskflowOrganizationId: orgId, recordType: 'contract' }).lean();
    expect(policy!.steps.map((s) => s.kinds)).toEqual([['msa'], ['amc']]);
    await expect(approvals.savePolicy(orgId, 'contract', { steps: [{ name: 'X', kind: 'users', userIds: [ids.lena], kinds: Array.from({ length: 21 }, (_, i) => `k${i}`) }] }, { userId: ids.sam })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('legal approves every MSA, whatever the value, through Submit for approval', async () => {
    const msa = await draft('Small MSA', 'msa', 1000);
    const page = await call('sam', 'GET', `/contracts/${msa}`);
    expect(page.body.data.approvalGate).toEqual({ needed: true, steps: ['Legal'], state: 'none' });

    const sent = await call('sam', 'POST', `/contracts/${msa}/submit-for-approval`);
    expect(sent.status).toBe(200);
    expect(sent.body.data).toMatchObject({ needed: true, state: 'pending' });
    const req = await pending(msa);
    expect(req!.steps.map((s) => s.name)).toEqual(['Legal']);
    expect(req!.recordKind).toBe('msa');
    expect((await call('sam', 'POST', `/contracts/${msa}/submit-for-approval`)).status).toBe(409);

    await approvals.decide(orgId, String(req!._id), { userId: ids.lena }, 'approve');
    expect((await call('sam', 'GET', `/contracts/${msa}`)).body.data.approvalGate.state).toBe('approved');
    // The approval covers the activation of the same terms.
    expect((await call('sam', 'PATCH', `/contracts/${msa}`, { status: 'active' })).status).toBe(200);
  });

  it('an AMC under 10k and any retainer need no approval; an AMC above 10k goes to finance only', async () => {
    const smallAmc = await draft('Small AMC', 'amc', 5000);
    expect((await call('sam', 'GET', `/contracts/${smallAmc}`)).body.data.approvalGate).toEqual({ needed: false, steps: [], state: 'none' });
    expect((await call('sam', 'POST', `/contracts/${smallAmc}/submit-for-approval`)).status).toBe(400);
    expect((await call('sam', 'PATCH', `/contracts/${smallAmc}`, { status: 'active' })).status).toBe(200);

    const retainer = await draft('Big retainer', 'retainer', 500000);
    expect((await call('sam', 'PATCH', `/contracts/${retainer}`, { status: 'active' })).status).toBe(200);

    const bigAmc = await draft('Big AMC', 'amc', 20000);
    const r = await call('sam', 'PATCH', `/contracts/${bigAmc}`, { status: 'active' });
    expect(r.status).toBe(409);
    expect((await pending(bigAmc))!.steps.map((s) => s.name)).toEqual(['Finance']);
  });
});

describe('renewals through the chain (AUT-302)', () => {
  const today = startOfUtcDay(new Date());
  const end = new Date(today.getTime() + 100 * DAY);
  const start = addMonthsUtc(new Date(end.getTime() + DAY), -12);
  let accountId = '';

  beforeAll(async () => {
    accountId = String((await CrmAccount.create({ taskflowOrganizationId: orgId, name: 'Acme' }))._id);
    await CrmPipeline.create({
      taskflowOrganizationId: orgId,
      name: 'Sales',
      isDefault: true,
      stages: [
        { name: 'Talking', order: 0, probability: 40 },
        { name: 'Won', order: 1, probability: 100, isWon: true },
        { name: 'Lost', order: 2, probability: 0, isLost: true },
      ],
    });
  });

  async function wonRenewal(title: string) {
    const c = await createContract(orgId, {
      accountId,
      title,
      kind: 'msa',
      value: 1000,
      currency: 'USD',
      billingCycle: 'annual',
      startDate: start.toISOString(),
      endDate: end.toISOString(),
      status: 'active',
      noticePeriodDays: 90,
      upliftPercent: 10,
      renewalOwnerId: ids.lena,
    });
    await CrmContract.updateOne({ _id: c._id }, { $unset: { renewalDealId: 1 } });
    await runRenewalDeals(new Date());
    const deal = await CrmDeal.findOne({ renewalOfContractId: c._id }).lean();
    await updateDeal(String(deal!._id), orgId, { status: 'won' }, { actorId: ids.sam });
    return { c, deal: deal! };
  }

  it('a renewal that raises the value waits for the chain and is applied once approved', async () => {
    const { c, deal } = await wonRenewal('Renewing MSA');
    const waiting = await CrmContract.findById(c._id).lean();
    expect(waiting?.value).toBe(1000);
    expect(waiting?.endDate).toEqual(end);
    expect(waiting?.pendingRenewal).toMatchObject({ value: 1100, currency: 'USD' });
    expect(String(waiting?.pendingRenewal?.dealId)).toBe(String(deal._id));
    const req = await pending(String(c._id));
    expect(req).toMatchObject({ amount: 1100, recordKind: 'msa' });
    expect(String(req!.requestedBy)).toBe(ids.sam);

    await approvals.decide(orgId, String(req!._id), { userId: ids.lena }, 'approve');
    const renewed = await CrmContract.findById(c._id).lean();
    expect(renewed?.value).toBe(1100);
    expect(renewed?.endDate!.getTime()).toBeGreaterThan(end.getTime());
    expect(renewed?.pendingRenewal).toBeUndefined();
    expect(renewed?.renewalHistory?.at(-1)).toMatchObject({ action: 'renewed', newValue: 1100, by: 'user' });
    expect(String(renewed?.renewalHistory?.at(-1)?.approvedBy)).toBe(ids.sam);
  });

  it('applies it straight away when the workspace says renewals need no approval', async () => {
    await updateContractSettings(orgId, { renewalsNeedApproval: false });
    const { c } = await wonRenewal('Renewing MSA two');
    const renewed = await CrmContract.findById(c._id).lean();
    expect(renewed?.value).toBe(1100);
    expect(renewed?.pendingRenewal).toBeUndefined();
    expect(await pending(String(c._id))).toBeNull();
    await updateContractSettings(orgId, { renewalsNeedApproval: true });
  });
});
