/**
 * AUT-140: the contract's billing cycle and milestone payments make draft invoices on time, retainer overage
 * is billed at period end, and the contract shows billed versus remaining.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { User } from '../../auth/user.model';
import { Organization } from '../../organizations/organization.model';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { Project } from '../../projects/project.model';
import { Milestone } from '../../milestones/milestone.model';
import { BillingInvoice } from '../../billing/models/billingInvoice.model';
import { CrmAccount } from '../models/crmAccount.model';
import { CrmContract } from '../models/crmContract.model';
import { CustomerOrg } from '../../customer-portal/customer-org/customerOrg.model';
import { Issue } from '../../issues/issue.model';
import { WorkLog } from '../../workLogs/workLog.model';
import { ServiceTicket } from '../../service-desk/models/serviceTicket.model';
import { getBillingDashboard } from '../../billing/billing.service';
import { hoursUsedFor } from './contractHours';
import { createContract, updateContract } from './contracts.service';
import {
  billingViewFor,
  buildInstalments,
  cyclePeriods,
  generateCycleSchedule,
  runContractBilling,
  setManualSchedule,
  setHoursSources,
  setOverageRate,
  termStartOf,
  upcomingContractInvoices,
} from './contractBilling.service';

jest.setTimeout(120_000);

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);

let mongo: MongoMemoryServer;
let orgId: mongoose.Types.ObjectId;
let adminId: mongoose.Types.ObjectId;
let accountId: mongoose.Types.ObjectId;
let projectId: mongoose.Types.ObjectId;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  adminId = (await User.create({ email: 'fin@example.test', name: 'Fin', password: 'not-used-123' }))._id as mongoose.Types.ObjectId;
  orgId = (await Organization.create({ name: 'Office', slug: 'office-aut140', createdBy: adminId }))._id as mongoose.Types.ObjectId;
  await OrganizationMember.create({ organization: orgId, user: adminId, role: 'org_admin', status: 'active' });
  accountId = (await CrmAccount.create({ taskflowOrganizationId: orgId, name: 'Globex' }))._id as mongoose.Types.ObjectId;
  projectId = (await Project.create({ name: 'Globex site', key: 'GLX', lead: adminId, taskflowOrganizationId: orgId }))._id as mongoose.Types.ObjectId;
});

afterAll(async () => {
  await new Promise((r) => setTimeout(r, 300));
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await Promise.all([CrmContract.deleteMany({}), BillingInvoice.deleteMany({}), Milestone.deleteMany({}), WorkLog.deleteMany({}), ServiceTicket.deleteMany({})]);
});

function contract(extra: Record<string, unknown> = {}) {
  return createContract(String(orgId), {
    accountId: String(accountId),
    title: 'Care plan',
    kind: 'retainer',
    value: 12000,
    currency: 'USD',
    billingCycle: 'monthly',
    startDate: '2027-01-01',
    endDate: '2027-12-31',
    status: 'active',
    ...extra,
  });
}

describe('schedule maths', () => {
  it('splits the term into billing periods and equal instalments that add up to the value', () => {
    expect(cyclePeriods(d('2027-01-01'), d('2027-12-31'), 'monthly')).toHaveLength(12);
    expect(cyclePeriods(d('2027-01-01'), d('2027-12-31'), 'quarterly').map((p) => p.end)).toEqual([d('2027-03-31'), d('2027-06-30'), d('2027-09-30'), d('2027-12-31')]);
    expect(cyclePeriods(d('2027-01-01'), d('2027-12-31'), 'one_time')).toEqual([{ start: d('2027-01-01'), end: d('2027-12-31') }]);
    const rows = buildInstalments({ value: 1000, startDate: d('2027-01-01'), endDate: d('2027-03-31'), billingCycle: 'monthly' });
    expect(rows.map((r) => r.amount)).toEqual([333.33, 333.33, 333.34]);
    expect(rows[0]).toMatchObject({ label: 'Instalment 1 of 3', dueDate: d('2027-01-01'), periodEnd: d('2027-01-31') });
    expect(termStartOf({ startDate: d('2026-01-01'), renewalHistory: [{ at: d('2026-12-31'), action: 'renewed', previousEndDate: d('2026-12-31'), newEndDate: d('2027-12-31'), by: 'user' }] })).toEqual(d('2027-01-01'));
  });
});

describe('contract billing', () => {
  it('a 12-month monthly retainer makes 12 draft invoices, each on its date, once', async () => {
    const c = await contract();
    const view = await generateCycleSchedule(String(c._id), String(orgId));
    expect(view.rows).toHaveLength(12);
    expect(view.upcoming).toBe(12000);

    expect(await runContractBilling(d('2027-03-10'))).toEqual({ invoiced: 3, overage: 0 });
    expect(await runContractBilling(d('2027-03-10'))).toEqual({ invoiced: 0, overage: 0 });
    const invoices = await BillingInvoice.find({ contractId: c._id }).sort({ servicePeriodStart: 1 }).lean();
    expect(invoices).toHaveLength(3);
    expect(invoices[0]).toMatchObject({ status: 'draft', total: 1000, currency: 'USD', servicePeriodStart: d('2027-01-01'), servicePeriodEnd: d('2027-01-31') });
    expect(invoices[0].lines[0]).toMatchObject({ sourceType: 'contract', billingType: 'retainer' });
    expect(String(invoices[0].accountId)).toBe(String(accountId));

    const mid = await billingViewFor(String(c._id), String(orgId));
    expect(mid).toMatchObject({ billedThisTerm: 3000, remaining: 9000, upcoming: 9000 });
    expect(mid.rows.filter((r) => r.status === 'invoiced').every((r) => r.invoice?.status === 'draft')).toBe(true);

    expect((await runContractBilling(d('2027-12-15'))).invoiced).toBe(9);
    expect(await BillingInvoice.countDocuments({ contractId: c._id })).toBe(12);
    expect((await billingViewFor(String(c._id), String(orgId))).remaining).toBe(0);
  });

  it('a value change re-spreads what is left over the rows not invoiced yet', async () => {
    const c = await contract();
    await generateCycleSchedule(String(c._id), String(orgId));
    await runContractBilling(d('2027-03-10'));
    await updateContract(String(c._id), String(orgId), { value: 15000 });
    const view = await billingViewFor(String(c._id), String(orgId));
    const scheduled = view.rows.filter((r) => r.status === 'scheduled');
    expect(scheduled).toHaveLength(9);
    expect(scheduled[0].amount).toBe(1333.33);
    expect(view.upcoming).toBe(12000);
    expect(view.rows.filter((r) => r.status === 'invoiced').map((r) => r.amount)).toEqual([1000, 1000, 1000]);
  });

  it('a milestone contract invoices a payment when its project milestone is done, and dated ones on their date', async () => {
    const ms = await Milestone.create({ project: projectId, name: 'Design signed off', status: 'open' });
    const c = await contract({ kind: 'other', value: 10000, billingCycle: 'one_time', projectId: String(projectId) });
    await expect(
      setManualSchedule(String(c._id), String(orgId), [{ label: 'Too much', amount: 20000, dueDate: '2027-02-01' }])
    ).rejects.toThrow('contract value is 10000');
    await expect(setManualSchedule(String(c._id), String(orgId), [{ label: 'No when', amount: 100 }])).rejects.toThrow('due date or a project milestone');
    await setManualSchedule(String(c._id), String(orgId), [
      { label: 'Design', percent: 40, milestoneId: String(ms._id) },
      { label: 'Launch', amount: 6000, dueDate: '2027-06-01' },
    ]);

    expect(await runContractBilling(d('2027-03-10'))).toEqual({ invoiced: 0, overage: 0 });
    await Milestone.updateOne({ _id: ms._id }, { $set: { status: 'completed' } });
    expect(await runContractBilling(d('2027-03-10'))).toEqual({ invoiced: 1, overage: 0 });
    const inv = await BillingInvoice.findOne({ contractId: c._id }).lean();
    expect(inv).toMatchObject({ total: 4000, status: 'draft' });
    expect(inv?.lines[0]).toMatchObject({ billingType: 'milestone', description: 'Care plan: Design' });

    expect((await runContractBilling(d('2027-06-01'))).invoiced).toBe(1);
    const view = await billingViewFor(String(c._id), String(orgId));
    expect(view).toMatchObject({ billedThisTerm: 10000, remaining: 0 });
    expect(view.rows[0].milestone).toMatchObject({ name: 'Design signed off', done: true });
  });

  it('bills retainer hours over the included hours at the overage rate when the period ends', async () => {
    const c = await contract({ hoursIncluded: 10, openingHoursUsed: 14, projectId: String(projectId) });
    // No overage rate: nothing is billed.
    expect((await runContractBilling(d('2027-02-05'))).overage).toBe(0);
    await CrmContract.updateOne({ _id: c._id }, { $unset: { overageCheckedThrough: 1 } });
    await setOverageRate(String(c._id), String(orgId), 50);

    expect((await runContractBilling(d('2027-01-20'))).overage).toBe(0);
    expect((await runContractBilling(d('2027-02-05'))).overage).toBe(1);
    expect((await runContractBilling(d('2027-02-06'))).overage).toBe(0);
    const inv = await BillingInvoice.findOne({ contractId: c._id }).lean();
    expect(inv).toMatchObject({ total: 200, servicePeriodStart: d('2027-01-01'), servicePeriodEnd: d('2027-01-31') });
    expect(inv?.lines[0]).toMatchObject({ quantity: 4, unitPrice: 50, billingType: 'hourly' });
    const view = await billingViewFor(String(c._id), String(orgId));
    expect(view.rows.find((r) => r.kind === 'overage')).toMatchObject({ hours: 4, rate: 50, amount: 200, status: 'invoiced' });
    // Overage is on top of the value.
    expect(view.remaining).toBe(12000);
  });

  it('a contract with only a customer organisation bills to its account, made when it has none (AUT-300)', async () => {
    const org = await CustomerOrg.create({ name: 'Initech', slug: 'initech-aut300', contactEmail: 'hi@initech.test', taskflowOrganizationId: orgId, createdBy: adminId });
    const c = await createContract(String(orgId), {
      customerOrgId: String(org._id),
      title: 'Initech support',
      kind: 'retainer',
      value: 3000,
      currency: 'USD',
      billingCycle: 'monthly',
      startDate: '2027-01-01',
      endDate: '2027-03-31',
      status: 'active',
    });
    await generateCycleSchedule(String(c._id), String(orgId));
    expect((await runContractBilling(d('2027-01-02'))).invoiced).toBe(1);
    const account = await CrmAccount.findOne({ taskflowOrganizationId: orgId, customerOrgId: org._id }).lean();
    expect(account).toMatchObject({ name: 'Initech', type: 'client' });
    const inv = await BillingInvoice.findOne({ contractId: c._id }).lean();
    expect(String(inv?.accountId)).toBe(String(account?._id));
    expect(String((await CrmContract.findById(c._id).lean())?.accountId)).toBe(String(account?._id));
    expect(String((await CustomerOrg.findById(org._id).lean())?.crmAccountId)).toBe(String(account?._id));
    // The next instalment reuses it.
    expect((await runContractBilling(d('2027-02-02'))).invoiced).toBe(1);
    expect(await CrmAccount.countDocuments({ taskflowOrganizationId: orgId, customerOrgId: org._id })).toBe(1);
  });

  it('counts overage hours from several projects and from the contract tickets (AUT-300)', async () => {
    const p2 = (await Project.create({ name: 'Globex app', key: 'GLA', lead: adminId, taskflowOrganizationId: orgId }))._id;
    const p3 = (await Project.create({ name: 'Support', key: 'SUP', lead: adminId, taskflowOrganizationId: orgId }))._id;
    const other = await Organization.create({ name: 'Other', slug: 'other-aut300', createdBy: adminId });
    const foreign = (await Project.create({ name: 'Elsewhere', key: 'ELS', lead: adminId, taskflowOrganizationId: other._id }))._id;
    const issueIn = async (project: unknown) => (await Issue.create({ title: 'Work', reporter: adminId, project }))._id;
    const [i1, i2, i3] = [await issueIn(projectId), await issueIn(p2), await issueIn(p3)];
    const log = (issue: unknown, hours: number) => WorkLog.create({ issue, author: adminId, minutesSpent: hours * 60, date: d('2027-01-15'), billable: true });
    await log(i1, 4);
    await log(i2, 5);
    await log(i3, 3);
    const c = await contract({ hoursIncluded: 6 });
    await ServiceTicket.create({ taskflowOrganizationId: orgId, contractId: c._id, subject: 'Bug', status: 'resolved', priority: 'medium', queue: 'support', linkedIssueId: i3 });

    await expect(setHoursSources(String(c._id), String(orgId), { projectIds: [String(foreign)] })).rejects.toMatchObject({ statusCode: 400 });
    const view = await setHoursSources(String(c._id), String(orgId), { projectIds: [String(projectId), String(p2)], fromTickets: true });
    expect(view.hoursSources).toEqual({ projectIds: [String(projectId), String(p2)], fromTickets: true });
    const fresh = await CrmContract.findById(c._id).lean();
    expect((await hoursUsedFor(fresh!, d('2027-01-20'))).hoursUsed).toBe(12);

    await setOverageRate(String(c._id), String(orgId), 10);
    expect((await runContractBilling(d('2027-02-02'))).overage).toBe(1);
    const inv = await BillingInvoice.findOne({ contractId: c._id }).lean();
    expect(inv?.lines[0]).toMatchObject({ quantity: 6, unitPrice: 10 });
  });

  it('lists the contract invoices coming up by month and currency on the billing dashboard (AUT-300)', async () => {
    const usd = await contract({ startDate: '2027-01-01', endDate: '2027-06-30' });
    await generateCycleSchedule(String(usd._id), String(orgId));
    const eur = await contract({ title: 'Euro plan', currency: 'EUR', value: 600, billingCycle: 'quarterly', startDate: '2027-01-01', endDate: '2027-06-30' });
    await generateCycleSchedule(String(eur._id), String(orgId));
    const up = await upcomingContractInvoices(orgId, d('2027-02-10'), 3);
    // January's row is not invoiced yet, so it counts in February.
    expect(up.byMonth).toEqual([
      { month: '2027-02', currency: 'EUR', amount: 300, count: 1 },
      { month: '2027-02', currency: 'USD', amount: 4000, count: 2 },
      { month: '2027-03', currency: 'USD', amount: 2000, count: 1 },
      { month: '2027-04', currency: 'EUR', amount: 300, count: 1 },
      { month: '2027-04', currency: 'USD', amount: 2000, count: 1 },
    ]);
    expect(up.next[0]).toMatchObject({ title: 'Care plan', amount: 2000, currency: 'USD' });
    const dash = await getBillingDashboard(String(orgId));
    expect(dash.upcomingContractInvoices.byMonth.length).toBeGreaterThan(0);
  });
});
