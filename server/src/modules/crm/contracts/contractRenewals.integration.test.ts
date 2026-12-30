/**
 * AUT-139: notice periods, a renewal deal made ahead of the notice deadline with the uplift, winning it renews
 * the contract with history, losing it lets the contract expire.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { User } from '../../auth/user.model';
import { Notification } from '../../notifications/notification.model';
import { Organization } from '../../organizations/organization.model';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { CrmAccount } from '../models/crmAccount.model';
import { CrmContract } from '../models/crmContract.model';
import { CrmContractSettings } from '../models/crmContractSettings.model';
import { CrmDeal } from '../models/crmDeal.model';
import { CrmPipeline } from '../models/crmPipeline.model';
import { ServiceTicket } from '../../service-desk/models/serviceTicket.model';
import { offboardingChecklist } from './contractOffboarding';
import { updateDeal } from '../deals/deals.service';
import { remindRenewals } from '../../reminders/reminders.service';
import { ReminderLog } from '../../reminders/reminderLog.model';
import { createContract, updateContract } from './contracts.service';
import { addMonthsUtc, runContractLifecycle, startOfUtcDay } from './contractLifecycle.service';
import { getContractSettings, updateContractSettings } from './contractSigning.service';
import { nextTermEnd, renewalsSummary, runRenewalDeals } from './contractRenewals.service';
import { keyDatesOf, noticeDeadlineOf, reminderBucket, upliftedValue } from './contractRenewalDates';

jest.setTimeout(120_000);

const DAY = 24 * 60 * 60 * 1000;
const d = (s: string) => new Date(`${s}T00:00:00.000Z`);

let mongo: MongoMemoryServer;
let orgId: mongoose.Types.ObjectId;
let adminId: mongoose.Types.ObjectId;
let ownerId: mongoose.Types.ObjectId;
let accountId: mongoose.Types.ObjectId;
let pipelineId: mongoose.Types.ObjectId;

// Dates around the real today, because renewing checks the new end date against today.
const now = new Date();
const today = startOfUtcDay(now);
const end = new Date(today.getTime() + 100 * DAY);
const start = addMonthsUtc(new Date(end.getTime() + DAY), -12);

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  adminId = (await User.create({ email: 'ada@example.test', name: 'Ada', password: 'not-used-123' }))._id as mongoose.Types.ObjectId;
  ownerId = (await User.create({ email: 'cody@example.test', name: 'Cody', password: 'not-used-123' }))._id as mongoose.Types.ObjectId;
  orgId = (await Organization.create({ name: 'Office', slug: 'office-aut139', createdBy: adminId }))._id as mongoose.Types.ObjectId;
  await OrganizationMember.create({ organization: orgId, user: adminId, role: 'org_admin', status: 'active' });
  await OrganizationMember.create({ organization: orgId, user: ownerId, role: 'org_member', status: 'active' });
  accountId = (await CrmAccount.create({ taskflowOrganizationId: orgId, name: 'Cleo Corp' }))._id as mongoose.Types.ObjectId;
  pipelineId = (
    await CrmPipeline.create({
      taskflowOrganizationId: orgId,
      name: 'Sales',
      isDefault: true,
      stages: [
        { name: 'Talking', order: 0, probability: 40 },
        { name: 'Won', order: 1, probability: 100, isWon: true },
        { name: 'Lost', order: 2, probability: 0, isLost: true },
      ],
    })
  )._id as mongoose.Types.ObjectId;
});

afterAll(async () => {
  await new Promise((r) => setTimeout(r, 300));
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await Promise.all([CrmContract.deleteMany({}), CrmDeal.deleteMany({}), ServiceTicket.deleteMany({}), Notification.deleteMany({}), ReminderLog.deleteMany({}), CrmContractSettings.deleteMany({})]);
});

function newContract(extra: Record<string, unknown> = {}) {
  return createContract(String(orgId), {
    accountId: String(accountId),
    title: 'Support plan',
    kind: 'retainer',
    value: 1200,
    currency: 'USD',
    billingCycle: 'annual',
    startDate: start.toISOString(),
    endDate: end.toISOString(),
    status: 'active',
    noticePeriodDays: 90,
    renewalTermMonths: 12,
    upliftPercent: 5,
    renewalOwnerId: String(ownerId),
    ...extra,
  });
}

describe('key dates', () => {
  it('works out the notice deadline from the renewal date, else the end date', () => {
    expect(noticeDeadlineOf({ renewalDate: d('2027-06-30'), endDate: d('2027-12-31'), noticePeriodDays: 90 })).toEqual(d('2027-04-01'));
    expect(noticeDeadlineOf({ endDate: d('2027-12-31'), noticePeriodDays: 0 })).toEqual(d('2027-12-31'));
    expect(noticeDeadlineOf({})).toBeNull();
    const k = keyDatesOf({ endDate: d('2027-12-31'), noticePeriodDays: 30 }, d('2027-11-21'));
    expect(k).toMatchObject({ noticeDeadline: d('2027-12-01'), daysToNotice: 10, daysToRenewal: 40 });
    expect(keyDatesOf({ endDate: d('2027-12-31') }).noticeDeadline).toBeNull();
    expect(upliftedValue(1200, 5)).toBe(1260);
    expect(reminderBucket(d('2027-12-01'), d('2027-11-21'), [30, 7, 1])).toBe(30);
    expect(reminderBucket(d('2027-12-01'), d('2027-11-28'), [30, 7, 1])).toBe(7);
    expect(reminderBucket(d('2027-12-01'), d('2027-09-01'), [30, 7, 1])).toBeNull();
  });

  it('repeats the term, or uses the renewal term, for the next end date', () => {
    expect(nextTermEnd({ startDate: d('2026-01-01'), endDate: d('2026-12-31'), billingCycle: 'annual' })).toEqual(d('2027-12-31'));
    expect(nextTermEnd({ startDate: d('2026-01-01'), endDate: d('2026-12-31'), billingCycle: 'annual', renewalTermMonths: 24 })).toEqual(d('2028-12-31'));
    expect(nextTermEnd({ startDate: d('2026-01-15'), endDate: d('2026-07-15'), billingCycle: 'monthly', renewalTermMonths: 3 })).toEqual(d('2026-10-15'));
  });
});

describe('renewal workflow', () => {
  it('keeps the notice deadline in step with the dates and refuses bad renewal terms', async () => {
    const c = await newContract();
    expect(c.noticeDeadline).toEqual(new Date(end.getTime() - 90 * DAY));
    const moved = await updateContract(String(c._id), String(orgId), { noticePeriodDays: 30 });
    expect(moved.noticeDeadline).toEqual(new Date(end.getTime() - 30 * DAY));
    await expect(updateContract(String(c._id), String(orgId), { upliftPercent: -150 })).rejects.toThrow('Renewal uplift');
    await expect(updateContract(String(c._id), String(orgId), { renewalOwnerId: String(new mongoose.Types.ObjectId()) })).rejects.toThrow('renewal owner');
  });

  it('alerts the renewal owner before the notice deadline', async () => {
    const c = await newContract();
    expect(await remindRenewals(now)).toBeGreaterThanOrEqual(1);
    const note = await Notification.findOne({ userId: ownerId }).lean();
    expect(note?.title).toBe('Notice deadline: Support plan');
    expect(note?.link).toBe(`/contracts/${c._id}`);
    // Once per reminder.
    const before = await Notification.countDocuments({});
    await remindRenewals(now);
    expect(await Notification.countDocuments({})).toBe(before);
  });

  it('makes one renewal deal with the uplift, and winning it starts the next term with history', async () => {
    const c = await newContract();
    expect(await runRenewalDeals(now)).toEqual({ created: 1 });
    expect(await runRenewalDeals(now)).toEqual({ created: 0 });

    const deal = await CrmDeal.findOne({ renewalOfContractId: c._id }).lean();
    expect(deal).toMatchObject({ title: 'Renewal: Support plan', value: 1260, currency: 'USD', status: 'open' });
    expect(String(deal?.ownerId)).toBe(String(ownerId));
    expect(String(deal?.pipelineId)).toBe(String(pipelineId));
    expect(deal?.expectedCloseDate).toEqual(new Date(end.getTime() - 90 * DAY));
    expect(String((await CrmContract.findById(c._id).lean())?.renewalDealId)).toBe(String(deal?._id));

    await updateDeal(String(deal!._id), String(orgId), { status: 'won' }, { actorId: String(adminId) });
    const after = await CrmContract.findById(c._id).lean();
    const newEnd = new Date(addMonthsUtc(new Date(end.getTime() + DAY), 12).getTime() - DAY);
    expect(after?.endDate).toEqual(newEnd);
    expect(after?.value).toBe(1260);
    expect(after?.noticeDeadline).toEqual(new Date(newEnd.getTime() - 90 * DAY));
    expect(after?.renewalDealId).toBeUndefined();
    expect(after?.renewalHistory?.at(-1)).toMatchObject({ action: 'renewed', previousEndDate: end, newEndDate: newEnd, previousValue: 1200, newValue: 1260, by: 'user' });
    // Ada won it, so she approved the new term, not Cody who owns the deal (AUT-298).
    expect(String(after?.renewalHistory?.at(-1)?.approvedBy)).toBe(String(adminId));
    expect(after?.valueHistory?.at(-1)).toMatchObject({ source: 'renewal' });
    expect(after?.original).toMatchObject({ value: 1200 });

    // Reopening and winning again does not renew twice.
    await CrmDeal.updateOne({ _id: deal!._id }, { $set: { status: 'open', stageId: (await CrmPipeline.findById(pipelineId).lean())!.stages[0]._id } });
    await updateDeal(String(deal!._id), String(orgId), { status: 'won' });
    expect((await CrmContract.findById(c._id).lean())?.endDate).toEqual(newEnd);
  });

  it('losing the renewal deal stops auto-renew so the contract expires at its end date', async () => {
    const c = await newContract({ autoRenew: true });
    await runRenewalDeals(now);
    const deal = await CrmDeal.findOne({ renewalOfContractId: c._id }).lean();
    await updateDeal(String(deal!._id), String(orgId), { status: 'lost', lossReason: 'Moving in-house' });

    const after = await CrmContract.findById(c._id).lean();
    expect(after?.autoRenew).toBe(false);
    expect(after?.status).toBe('active');
    expect(after?.renewalHistory?.at(-1)).toMatchObject({ action: 'renewal_lost', reason: 'Moving in-house', previousEndDate: end });
    const titles = (await Notification.find({ userId: ownerId }).lean()).map((n) => n.title);
    expect(titles).toContain('Renewal lost: Support plan');

    expect(await runContractLifecycle(new Date(end.getTime() + 2 * DAY))).toEqual({ renewed: 0, expired: 1 });
    expect((await CrmContract.findById(c._id).lean())?.status).toBe('expired');
  });

  it('refuses to reopen a won renewal deal unless the renewal is undone, and undoing restores the term (AUT-298)', async () => {
    const c = await newContract();
    await runRenewalDeals(now);
    const deal = await CrmDeal.findOne({ renewalOfContractId: c._id }).lean();
    await updateDeal(String(deal!._id), String(orgId), { status: 'won' }, { actorId: String(adminId) });
    const renewed = await CrmContract.findById(c._id).lean();
    expect(renewed?.value).toBe(1260);

    await expect(updateDeal(String(deal!._id), String(orgId), { status: 'open' }, { actorId: String(adminId) })).rejects.toMatchObject({
      statusCode: 409,
      details: { code: 'renewal_applied', action: 'renewed' },
    });
    expect((await CrmDeal.findById(deal!._id).lean())?.status).toBe('won');

    await updateDeal(String(deal!._id), String(orgId), { status: 'open', undoRenewal: true }, { actorId: String(adminId) });
    const back = await CrmContract.findById(c._id).lean();
    expect((await CrmDeal.findById(deal!._id).lean())?.status).toBe('open');
    expect(back?.endDate).toEqual(end);
    expect(back?.value).toBe(1200);
    expect(String(back?.renewalDealId)).toBe(String(deal!._id));
    expect(back?.renewalHistory?.find((h) => h.action === 'renewed')?.undoneAt).toBeInstanceOf(Date);
    expect(back?.renewalHistory?.at(-1)).toMatchObject({ action: 'renewal_undone', by: 'user', newEndDate: end, newValue: 1200 });
    expect(String(back?.renewalHistory?.at(-1)?.approvedBy)).toBe(String(adminId));
    expect(renewalsSummary([back as never], now).renewed).toBe(0);

    // Winning it again renews again, because the earlier renewal was undone.
    await updateDeal(String(deal!._id), String(orgId), { status: 'won' }, { actorId: String(ownerId) });
    const again = await CrmContract.findById(c._id).lean();
    expect(again?.value).toBe(1260);
    expect(again?.endDate).toEqual(renewed?.endDate);
    expect(String(again?.renewalHistory?.at(-1)?.approvedBy)).toBe(String(ownerId));
  });

  it('reopening a lost renewal deal turns auto-renew back on only when asked, and a system win records no approver (AUT-298)', async () => {
    const c = await newContract({ autoRenew: true });
    await runRenewalDeals(now);
    const deal = await CrmDeal.findOne({ renewalOfContractId: c._id }).lean();
    await updateDeal(String(deal!._id), String(orgId), { status: 'lost', lossReason: 'Too expensive' }, { actorId: String(adminId) });
    const lost = await CrmContract.findById(c._id).lean();
    expect(lost?.autoRenew).toBe(false);
    expect(String(lost?.renewalHistory?.at(-1)?.approvedBy)).toBe(String(adminId));

    await expect(updateDeal(String(deal!._id), String(orgId), { status: 'open' })).rejects.toMatchObject({ statusCode: 409 });
    expect((await CrmContract.findById(c._id).lean())?.autoRenew).toBe(false);

    // The customer accepts a quotation after all: the loss is undone and the system renews it, with no approver.
    const { winDeal } = await import('../deals/deals.service');
    await winDeal(String(orgId), deal!._id, 'Customer accepted the quotation');
    const after = await CrmContract.findById(c._id).lean();
    expect(after?.autoRenew).toBe(true);
    expect(after?.value).toBe(1260);
    const last = after?.renewalHistory?.at(-1);
    expect(last).toMatchObject({ action: 'renewed', by: 'system' });
    expect(last?.approvedBy).toBeUndefined();
  });

  it('a lost renewal starts an offboarding checklist and flags open tickets, and reopening the deal clears them (AUT-299)', async () => {
    const c = await newContract({ autoRenew: true });
    const mk = (subject: string, status: string, extra: Record<string, unknown> = {}) =>
      ServiceTicket.create({ taskflowOrganizationId: orgId, accountId, subject, status, priority: 'medium', queue: 'support', ...extra });
    const open = await mk('Login broken', 'open');
    const viaContract = await mk('Report slow', 'in_progress', { accountId: undefined, contractId: c._id });
    const closed = await mk('Old one', 'closed');
    const other = await ServiceTicket.create({ taskflowOrganizationId: orgId, subject: 'Other customer', status: 'open', priority: 'low', queue: 'support' });

    await runRenewalDeals(now);
    const deal = await CrmDeal.findOne({ renewalOfContractId: c._id }).lean();
    await updateDeal(String(deal!._id), String(orgId), { status: 'lost', lossReason: 'Budget cut' }, { actorId: String(adminId) });

    const lost = await CrmContract.findById(c._id).lean();
    expect(lost?.offboarding).toMatchObject({ supportEndsOn: end, ticketsFlagged: 2 });
    const tasks = (lost?.obligations ?? []).filter((o) => o.kind === 'offboarding');
    expect(tasks).toHaveLength(5);
    expect(tasks.every((o) => o.party === 'us' && o.status === 'open' && String(o.ownerId) === String(ownerId))).toBe(true);
    expect(tasks.some((o) => /2 open tickets/.test(o.title))).toBe(true);
    expect(tasks.every((o) => o.dueDate.getTime() >= today.getTime() && o.dueDate.getTime() <= end.getTime() + DAY)).toBe(true);

    const flagged = await ServiceTicket.find({ supportEndsContractId: c._id }).lean();
    expect(flagged.map((t) => String(t._id)).sort()).toEqual([String(open._id), String(viaContract._id)].sort());
    expect(flagged[0].supportEndsOn).toEqual(end);
    expect(flagged[0].comments.at(-1)).toMatchObject({ internal: true, body: expect.stringMatching(/^Support for this customer ends on/) });
    expect((await ServiceTicket.findById(closed._id).lean())?.supportEndsOn).toBeUndefined();
    expect((await ServiceTicket.findById(other._id).lean())?.supportEndsOn).toBeUndefined();
    const body = (await Notification.findOne({ userId: ownerId, title: 'Renewal lost: Support plan' }).lean())?.body;
    expect(body).toMatch(/offboarding checklist/);
    expect(body).toMatch(/2 open tickets are flagged/);

    await updateDeal(String(deal!._id), String(orgId), { status: 'open', undoRenewal: true }, { actorId: String(adminId) });
    const back = await CrmContract.findById(c._id).lean();
    expect(back?.offboarding).toBeUndefined();
    expect(back?.autoRenew).toBe(true);
    expect((back?.obligations ?? []).filter((o) => o.kind === 'offboarding').every((o) => o.status === 'cancelled')).toBe(true);
    expect(await ServiceTicket.countDocuments({ supportEndsContractId: c._id })).toBe(0);
    expect((await ServiceTicket.findById(open._id).lean())?.comments.at(-1)?.body).toMatch(/Support no longer ends/);
  });

  it('keeps the offboarding due dates between today and the day after support ends', () => {
    const list = offboardingChecklist(d('2027-03-31'), 0, d('2027-01-01'));
    expect(list.map((x) => x.dueDate)).toEqual([d('2027-01-08'), d('2027-03-24'), d('2027-03-31'), d('2027-03-31'), d('2027-04-01')]);
    // Support ending in 3 days: nothing is due before today.
    expect(offboardingChecklist(d('2027-01-04'), 1, d('2027-01-01')).map((x) => x.dueDate)[1]).toEqual(d('2027-01-01'));
    expect(offboardingChecklist(d('2027-01-04'), 1, d('2027-01-01'))[2].title).toBe('Resolve or hand over the 1 open ticket');
  });

  it('refuses to undo a renewal the contract has moved on from (AUT-298)', async () => {
    const c = await newContract();
    await runRenewalDeals(now);
    const deal = await CrmDeal.findOne({ renewalOfContractId: c._id }).lean();
    await updateDeal(String(deal!._id), String(orgId), { status: 'won' }, { actorId: String(adminId) });
    await CrmContract.updateOne({ _id: c._id }, { $push: { renewalHistory: { at: new Date(), action: 'auto_renewed', by: 'system' } } });
    await expect(updateDeal(String(deal!._id), String(orgId), { status: 'open', undoRenewal: true })).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(/changed since/),
    });
  });

  it('follows the workspace settings for renewal deals and reminders', async () => {
    expect(await getContractSettings(String(orgId))).toMatchObject({
      requireSignatureToActivate: false,
      renewalReminderDays: [30, 7, 1],
      renewalDealsEnabled: true,
      renewalDealLeadDays: 30,
      renewalPipelineId: null,
    });
    await expect(updateContractSettings(String(orgId), { renewalReminderDays: [400] })).rejects.toThrow('0 to 365');
    await expect(updateContractSettings(String(orgId), {})).rejects.toThrow('Nothing to change');
    await updateContractSettings(String(orgId), { renewalDealsEnabled: false, renewalReminderDays: [7, 60, 7] });
    expect(await getContractSettings(String(orgId))).toMatchObject({ renewalDealsEnabled: false, renewalReminderDays: [60, 7] });
    await newContract();
    expect(await runRenewalDeals(now)).toEqual({ created: 0 });

    // A short lead time waits until the deadline is close.
    await updateContractSettings(String(orgId), { renewalDealsEnabled: true, renewalDealLeadDays: 5 });
    expect(await runRenewalDeals(now)).toEqual({ created: 0 });
    expect(await runRenewalDeals(new Date(now.getTime() + 6 * DAY))).toEqual({ created: 1 });
  });
});

describe('renewals dashboard', () => {
  it('gives the renewal rate, value kept and lost, and notice deadlines coming up', () => {
    const at = d('2027-05-01');
    const summary = renewalsSummary(
      [
        { _id: 'a', title: 'A', status: 'active', value: 1000, currency: 'USD', renewalHistory: [{ at: d('2027-03-01'), action: 'renewed', newValue: 1100, currency: 'USD', by: 'user' }] },
        { _id: 'b', title: 'B', status: 'active', value: 500, currency: 'USD', renewalHistory: [{ at: d('2027-02-01'), action: 'auto_renewed', by: 'system' }] },
        { _id: 'c', title: 'C', status: 'expired', value: 800, currency: 'USD', renewalHistory: [{ at: d('2027-04-01'), action: 'expired', by: 'system' }] },
        { _id: 'd', title: 'D', status: 'active', value: 300, currency: 'USD', endDate: d('2027-08-31'), noticePeriodDays: 60, noticeDeadline: d('2027-07-02') },
        { _id: 'e', title: 'E', status: 'active', value: 300, currency: 'USD', renewalHistory: [{ at: d('2025-01-01'), action: 'expired', by: 'system' }] },
      ] as never,
      at
    );
    expect(summary).toMatchObject({ renewed: 2, lost: 1, renewalRate: 66.7, currency: 'USD' });
    expect(summary.retained.value).toBe(1600);
    expect(summary.lostValue.value).toBe(800);
    expect(summary.upcomingNoticeDeadlines.map((x) => x.title)).toEqual(['D']);
    expect(summary.upcomingNoticeDeadlines[0].daysToNotice).toBe(62);
  });
});
