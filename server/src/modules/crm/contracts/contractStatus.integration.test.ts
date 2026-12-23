/**
 * AUT-135: contract status follows an allowed path, activating needs the essentials, cancelling needs a reason,
 * only unreferenced drafts can be deleted, and every change is audited.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { AuditLog } from '../../auditLogs/auditLog.model';
import { flushAuditLogs } from '../../auditLogs/logAudit';
import { User } from '../../auth/user.model';
import { BillingInvoice } from '../../billing/models/billingInvoice.model';
import { Organization } from '../../organizations/organization.model';
import { CrmAccount } from '../models/crmAccount.model';
import { CrmContract } from '../models/crmContract.model';
import { createContract, deleteContract, updateContract } from './contracts.service';
import { runContractLifecycle } from './contractLifecycle.service';

jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let org: string;
let user: string;
let accountId: string;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  user = String((await User.create({ email: 'carl@example.test', name: 'Carl', password: 'not-used-123' }))._id);
  org = String((await Organization.create({ name: 'Co', slug: 'aut135', createdBy: user }))._id);
  accountId = String((await CrmAccount.create({ taskflowOrganizationId: org, name: 'Northwind' }))._id);
});

afterAll(async () => {
  await flushAuditLogs();
  await mongoose.disconnect();
  await mongo.stop();
});

const draft = (extra: Record<string, unknown> = {}) =>
  createContract(org, { title: 'Support', kind: 'retainer', accountId, startDate: '2027-01-01', ...extra }, user);

type StatusView = { status?: string; cancelReason?: string; cancelledAt?: unknown; statusHistory?: Array<{ from: string; to: string; by?: unknown }> };
const asView = (v: unknown) => v as StatusView;

async function expectError(p: Promise<unknown>, status: number, message: RegExp) {
  await expect(p).rejects.toMatchObject({ statusCode: status, message: expect.stringMatching(message) });
}

describe('status moves', () => {
  it('activates a draft only with a value and an end date, and keeps the history', async () => {
    const c = await draft();
    const id = String(c._id);
    await expectError(updateContract(id, org, { status: 'active' }, user), 400, /a value and an end date/);
    const active = asView(await updateContract(id, org, { status: 'active', value: 1200, endDate: '2027-12-31' }, user));
    expect(active.status).toBe('active');
    expect(active.statusHistory?.map((h) => `${h.from}>${h.to}`)).toEqual(['draft>draft', 'draft>active']);
    expect(String(active.statusHistory?.[1].by)).toBe(user);
    // An active contract can't lose its value.
    await expectError(updateContract(id, org, { value: 0 }, user), 400, /a value/);
  });

  it('refuses moves off the path and needs a reason to cancel', async () => {
    const c = await draft();
    const id = String(c._id);
    await expectError(updateContract(id, org, { status: 'expired' }, user), 400, /from draft to expired/);
    await expectError(updateContract(id, org, { status: 'cancelled' }, user), 400, /reason/);
    const cancelled = asView(await updateContract(id, org, { status: 'cancelled', cancelReason: 'Customer chose another vendor' }, user));
    expect(cancelled.cancelReason).toBe('Customer chose another vendor');
    expect(cancelled.cancelledAt).toBeTruthy();
    await expectError(updateContract(id, org, { status: 'active', value: 5, endDate: '2027-12-31' }, user), 400, /cancelled contract cannot be changed back/);
  });

  it('brings an expired contract back only as a renewal with a new end date', async () => {
    const c = await createContract(org, { title: 'Old', kind: 'msa', accountId, startDate: '2025-01-01', endDate: '2025-12-31', value: 900, status: 'active' }, user);
    const id = String(c._id);
    await runContractLifecycle();
    expect((await CrmContract.findById(id).lean())?.status).toBe('expired');
    await expectError(updateContract(id, org, { status: 'active' }, user), 400, /renewed/);
    await expectError(updateContract(id, org, { status: 'active', endDate: '2026-01-31' }, user), 400, /renewed/);
    const renewed = asView(await updateContract(id, org, { status: 'active', endDate: '2099-12-31' }, user));
    expect(renewed.status).toBe('active');
    expect(renewed.statusHistory?.map((h) => h.to)).toEqual(['active', 'expired', 'active']);
  });

  it('starts new contracts as draft or active only', async () => {
    await expectError(draft({ status: 'expired' }), 400, /draft or active/);
    await expectError(draft({ status: 'active' }), 400, /before it can be active/);
    const ok = await draft({ status: 'active', value: 10, endDate: '2027-02-01' });
    expect(ok.status).toBe('active');
  });
});

describe('delete', () => {
  it('deletes only unreferenced drafts', async () => {
    const used = await draft();
    await BillingInvoice.create({
      taskflowOrganizationId: org,
      accountId,
      contractId: used._id,
      number: 'INV-1',
      status: 'draft',
      issueDate: new Date(),
      dueDate: new Date(),
      currency: 'USD',
      subtotal: 0,
      taxTotal: 0,
      total: 0,
      lines: [],
    } as never);
    await expectError(deleteContract(String(used._id), org, user), 409, /used by 1 invoice\. Cancel it instead/);

    const live = await draft({ status: 'active', value: 10, endDate: '2027-02-01' });
    await expectError(deleteContract(String(live._id), org, user), 409, /Only a draft/);

    const spare = await draft();
    expect(await deleteContract(String(spare._id), org, user)).toEqual({ deleted: true });
    expect(await CrmContract.findById(spare._id)).toBeNull();
  });
});

describe('audit', () => {
  it('records create, edits, status changes, deletes and the lifecycle job', async () => {
    await AuditLog.deleteMany({});
    const c = await draft();
    const id = String(c._id);
    await updateContract(id, org, { notes: 'Call first' }, user);
    await updateContract(id, org, { status: 'cancelled', cancelReason: 'Lost' }, user);
    const spare = await draft();
    await deleteContract(String(spare._id), org, user);
    await createContract(org, { title: 'Lapsing', kind: 'msa', accountId, startDate: '2025-01-01', endDate: '2025-06-30', value: 9, status: 'active' }, user);
    await runContractLifecycle();
    await flushAuditLogs();
    const actions = (await AuditLog.find({ resourceType: 'crm_contract' }).sort({ createdAt: 1 }).lean()).map((a) => a.action);
    expect(actions).toEqual(
      expect.arrayContaining(['contract.created', 'contract.updated', 'contract.status_changed', 'contract.deleted'])
    );
    const cancel = await AuditLog.findOne({ resourceType: 'crm_contract', resourceId: id, action: 'contract.status_changed' }).lean();
    expect(cancel?.meta).toMatchObject({ from: 'draft', to: 'cancelled', reason: 'Lost' });
    expect(await AuditLog.countDocuments({ resourceType: 'crm_contract', actorType: 'system', action: 'contract.status_changed' })).toBeGreaterThanOrEqual(1);
  });
});
