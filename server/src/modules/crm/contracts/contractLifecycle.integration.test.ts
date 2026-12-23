/**
 * AUT-131: contracts past their end date expire or auto-renew, and tickets only inherit the SLA of an
 * in-date contract.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { User } from '../../auth/user.model';
import { Notification } from '../../notifications/notification.model';
import { Organization } from '../../organizations/organization.model';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { SlaPolicy } from '../../service-desk/models/slaPolicy.model';
import { createTicket } from '../../service-desk/tickets.service';
import { CrmAccount } from '../models/crmAccount.model';
import { CrmContract } from '../models/crmContract.model';
import { addMonthsUtc, nextEndDate, runContractLifecycle } from './contractLifecycle.service';

jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let orgId: mongoose.Types.ObjectId;
let adminId: mongoose.Types.ObjectId;
let accountId: mongoose.Types.ObjectId;
let slaId: mongoose.Types.ObjectId;

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const NOW = new Date('2027-03-10T09:00:00.000Z');

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const admin = await User.create({ email: 'carl@example.test', name: 'Carl', password: 'not-used-123' });
  adminId = admin._id as mongoose.Types.ObjectId;
  const org = await Organization.create({ name: 'Office', slug: 'office-aut131', createdBy: adminId });
  orgId = org._id as mongoose.Types.ObjectId;
  await OrganizationMember.create({ organization: orgId, user: adminId, role: 'org_admin', status: 'active' });
  accountId = (await CrmAccount.create({ taskflowOrganizationId: orgId, name: 'Northwind' }))._id as mongoose.Types.ObjectId;
  slaId = (
    await SlaPolicy.create({
      taskflowOrganizationId: orgId,
      name: 'Gold',
      targets: [{ priority: 'medium', firstResponseMinutes: 60, resolutionMinutes: 480 }],
    })
  )._id as mongoose.Types.ObjectId;
});

afterAll(async () => {
  // Let the ticket events finish before the database goes away.
  await new Promise((r) => setTimeout(r, 300));
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await CrmContract.deleteMany({});
  await Notification.deleteMany({});
});

function contract(extra: Record<string, unknown>) {
  return CrmContract.create({ taskflowOrganizationId: orgId, accountId, title: 'Support', status: 'active', value: 1200, ...extra });
}

describe('next term', () => {
  it('reads inclusive and exclusive month terms, day terms and the billing cycle', () => {
    expect(nextEndDate({ startDate: d('2026-01-01'), endDate: d('2026-12-31'), billingCycle: 'monthly' })).toEqual(d('2027-12-31'));
    expect(nextEndDate({ startDate: d('2026-01-15'), endDate: d('2026-04-15'), billingCycle: 'monthly' })).toEqual(d('2026-07-15'));
    expect(nextEndDate({ startDate: d('2026-01-01'), endDate: d('2026-01-10'), billingCycle: 'monthly' })).toEqual(d('2026-01-20'));
    expect(nextEndDate({ startDate: d('2026-05-01'), endDate: d('2026-05-01'), billingCycle: 'quarterly' })).toEqual(d('2026-08-01'));
    expect(nextEndDate({ startDate: d('2026-05-01'), endDate: d('2026-05-01'), billingCycle: 'one_time' })).toBeNull();
    expect(addMonthsUtc(d('2027-01-31'), 1)).toEqual(d('2027-02-28'));
  });
});

describe('daily lifecycle job', () => {
  it('expires a lapsed contract, keeps one ending today, and notifies the admin', async () => {
    const lapsed = await contract({ startDate: d('2026-03-01'), endDate: d('2027-03-09'), slaPolicyId: slaId });
    const today = await contract({ startDate: d('2026-03-11'), endDate: d('2027-03-10') });

    expect(await runContractLifecycle(NOW)).toEqual({ renewed: 0, expired: 1 });
    const after = await CrmContract.findById(lapsed._id).lean();
    expect(after?.status).toBe('expired');
    expect(after?.renewalHistory?.[0]).toMatchObject({ action: 'expired', previousEndDate: d('2027-03-09'), by: 'system' });
    expect((await CrmContract.findById(today._id).lean())?.status).toBe('active');

    const notes = await Notification.find({ userId: adminId }).lean();
    expect(notes.map((n) => n.title)).toEqual(['Contract expired: Support']);

    // Running again changes nothing and sends nothing more.
    expect(await runContractLifecycle(NOW)).toEqual({ renewed: 0, expired: 0 });
    expect(await Notification.countDocuments({ userId: adminId })).toBe(1);
  });

  it('auto-renews by one term, catching up missed terms, and moves the renewal date with it', async () => {
    const yearly = await contract({ startDate: d('2026-03-01'), endDate: d('2027-02-28'), renewalDate: d('2027-02-28'), autoRenew: true });
    const monthly = await contract({ startDate: d('2026-12-01'), endDate: d('2026-12-31'), autoRenew: true });

    expect(await runContractLifecycle(NOW)).toEqual({ renewed: 2, expired: 0 });
    const y = await CrmContract.findById(yearly._id).lean();
    expect(y?.status).toBe('active');
    expect(y?.endDate).toEqual(d('2028-02-29'));
    expect(y?.renewalDate).toEqual(d('2028-02-29'));
    expect(y?.renewalHistory?.[0]).toMatchObject({ action: 'auto_renewed', previousEndDate: d('2027-02-28'), newEndDate: d('2028-02-29'), terms: 1 });

    const m = await CrmContract.findById(monthly._id).lean();
    expect(m?.endDate).toEqual(d('2027-03-31'));
    expect(m?.renewalHistory?.[0]).toMatchObject({ terms: 3 });

    const titles = (await Notification.find({ userId: adminId }).lean()).map((n) => n.title).sort();
    expect(titles).toEqual(['Contract auto-renewed: Support', 'Contract auto-renewed: Support']);
  });

  it('expires an auto-renew contract that has no next term', async () => {
    const once = await contract({ startDate: d('2027-01-01'), endDate: d('2027-01-01'), billingCycle: 'one_time', autoRenew: true });
    expect(await runContractLifecycle(NOW)).toEqual({ renewed: 0, expired: 1 });
    expect((await CrmContract.findById(once._id).lean())?.status).toBe('expired');
  });

  it('leaves drafts, cancelled and open-ended contracts alone', async () => {
    await contract({ startDate: d('2026-01-01'), endDate: d('2026-02-01'), status: 'draft' });
    await contract({ startDate: d('2026-01-01'), endDate: d('2026-02-01'), status: 'cancelled' });
    await contract({ startDate: d('2026-01-01') });
    expect(await runContractLifecycle(NOW)).toEqual({ renewed: 0, expired: 0 });
  });
});

describe('ticket SLA inheritance', () => {
  it('uses only an active contract whose dates cover today', async () => {
    // Still marked active (the job has not run yet) but ended last year.
    await contract({ startDate: d('2025-01-01'), endDate: d('2025-12-31'), slaPolicyId: slaId });
    // Starts next year.
    await contract({ startDate: d('2099-01-01'), endDate: d('2099-12-31'), slaPolicyId: slaId });
    const before = await createTicket(String(orgId), { subject: 'Printer', accountId, priority: 'medium' }, String(adminId));
    expect(before.slaPolicyId ?? null).toBeNull();
    expect(before.contractId ?? null).toBeNull();

    const live = await contract({ startDate: d('2026-01-01'), slaPolicyId: slaId });
    const after = await createTicket(String(orgId), { subject: 'Printer again', accountId, priority: 'medium' }, String(adminId));
    expect(String(after.slaPolicyId)).toBe(String(slaId));
    expect(String(after.contractId)).toBe(String(live._id));
  });
});
