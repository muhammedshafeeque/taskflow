/**
 * AUT-134: retainer hours are worked out once, from time logged in the contract's current billing period.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { User } from '../../auth/user.model';
import { Issue } from '../../issues/issue.model';
import { Organization } from '../../organizations/organization.model';
import { Project } from '../../projects/project.model';
import { WorkLog } from '../../workLogs/workLog.model';
import { CrmAccount } from '../models/crmAccount.model';
import { CrmContract } from '../models/crmContract.model';
import { currentPeriod, hoursUsedFor } from './contractHours';
import { getContractBurnDown, getContractById, getContractsHubDashboard, updateContract } from './contracts.service';

jest.setTimeout(120_000);

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
let mongo: MongoMemoryServer;
let org: string;
let userId: mongoose.Types.ObjectId;
let projectId: string;
let issueId: mongoose.Types.ObjectId;
let accountId: string;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  userId = (await User.create({ email: 'rita@example.test', name: 'Rita', password: 'not-used-123' }))._id as mongoose.Types.ObjectId;
  org = String((await Organization.create({ name: 'Co', slug: 'aut134', createdBy: userId }))._id);
  accountId = String((await CrmAccount.create({ taskflowOrganizationId: org, name: 'Northwind' }))._id);
  projectId = String((await Project.create({ name: 'Support', key: 'SUP', lead: userId, taskflowOrganizationId: org }))._id);
  issueId = (await Issue.create({ title: 'Fixes', reporter: userId, project: projectId }))._id as mongoose.Types.ObjectId;
  const log = (date: string, hours: number, billable = true) =>
    WorkLog.create({ issue: issueId, author: userId, minutesSpent: hours * 60, date: d(date), billable });
  await log('2026-12-20', 200); // last year, before the contract
  await log('2027-01-31', 5); // first month, last day
  await log('2027-02-01', 3); // second month, first day
  await log('2027-02-28', 4, false); // second month, not billable
  await log('2027-03-01', 7); // third month
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

const retainer = (extra: Record<string, unknown> = {}) => ({
  taskflowOrganizationId: org,
  accountId,
  projectId,
  title: 'Support retainer',
  kind: 'retainer',
  status: 'active',
  billingCycle: 'monthly',
  hoursIncluded: 40,
  startDate: d('2027-01-01'),
  endDate: d('2027-12-31'),
  ...extra,
});

describe('current period', () => {
  it('follows the billing cycle from the start date and stops at the end date', () => {
    const c = retainer();
    expect(currentPeriod(c, new Date('2027-02-15T12:00:00Z'))).toEqual({ from: d('2027-02-01'), to: d('2027-03-01'), first: false });
    expect(currentPeriod(c, new Date('2027-01-01T00:00:00Z'))).toEqual({ from: d('2027-01-01'), to: d('2027-02-01'), first: true });
    expect(currentPeriod(c, new Date('2026-06-01T00:00:00Z')).first).toBe(true);
    // After the end: the last period.
    expect(currentPeriod(c, new Date('2028-05-01T00:00:00Z'))).toEqual({ from: d('2027-12-01'), to: d('2028-01-01'), first: false });
    expect(currentPeriod(retainer({ billingCycle: 'quarterly', startDate: d('2027-01-15') }), new Date('2027-06-01T00:00:00Z'))).toEqual({
      from: d('2027-04-15'),
      to: d('2027-07-15'),
      first: false,
    });
    expect(currentPeriod(retainer({ billingCycle: 'one_time' }), new Date('2027-06-01T00:00:00Z'))).toEqual({ from: d('2027-01-01'), to: d('2028-01-01'), first: true });
  });
});

describe('hours used', () => {
  it('counts only time inside the period, and only billable time when asked', async () => {
    const feb = new Date('2027-02-15T12:00:00Z');
    expect((await hoursUsedFor(retainer(), feb)).hoursUsed).toBe(7);
    expect((await hoursUsedFor(retainer({ billableOnly: true }), feb)).hoursUsed).toBe(3);
    const jan = await hoursUsedFor(retainer({ openingHoursUsed: 10 }), new Date('2027-01-20T00:00:00Z'));
    expect(jan).toMatchObject({ hoursUsed: 15, loggedHours: 5, openingHours: 10, hoursRemaining: 25, percentUsed: 38 });
    // The opening balance belongs to the first period only.
    expect((await hoursUsedFor(retainer({ openingHoursUsed: 10 }), feb)).openingHours).toBe(0);
  });

  it('gives the same figure on the burn-down, the contract page and the dashboard, and ignores a typed hoursUsed', async () => {
    await CrmContract.deleteMany({});
    // Started this month so "now" falls in its first period, with a stale hand-typed figure.
    const start = new Date();
    start.setUTCDate(1);
    start.setUTCHours(0, 0, 0, 0);
    const c = await CrmContract.create(retainer({ startDate: start, endDate: undefined, hoursUsed: 99, openingHoursUsed: 2 }));
    const expected = (await hoursUsedFor(c.toObject())).hoursUsed;
    expect(expected).not.toBe(99);
    const burn = await getContractBurnDown(String(c._id), org);
    const detail = await getContractById(String(c._id), org);
    const dash = await getContractsHubDashboard(org);
    expect(burn.hoursUsed).toBe(expected);
    expect(detail.hoursUsed).toBe(expected);
    expect(dash.retainerBurn[0].hoursUsed).toBe(expected);

    // hoursUsed can no longer be typed in; the opening balance can.
    await updateContract(String(c._id), org, { hoursUsed: 500, openingHoursUsed: 6 });
    expect((await getContractBurnDown(String(c._id), org)).hoursUsed).toBe(expected + 4);
  });
});
