import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { changeSubscription, createSubscription, deleteInvoice, generateSubscriptionInvoice, updateBillingSettings } from './billing.service';
import { BillingSubscription } from './models/billingSubscription.model';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { Project } from '../projects/project.model';
import { Issue } from '../issues/issue.model';
import { WorkLog } from '../workLogs/workLog.model';
import { ServiceTicket } from '../service-desk/models/serviceTicket.model';
import { remindSubscriptionRenewals } from '../reminders/reminders.service';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { ReminderLog } from '../reminders/reminderLog.model';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const orgOid = new mongoose.Types.ObjectId();
const org = String(orgOid);
const user = new mongoose.Types.ObjectId();
const owner = new mongoose.Types.ObjectId();
const DAY = 86_400_000;
let mongo: MongoMemoryServer;
let accountId = '';

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const ymd = (x?: Date | string | null) => (x ? new Date(x).toISOString().slice(0, 10) : null);

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  // Dropping the database drops the unique index that makes each reminder send once; build it again.
  await ReminderLog.syncIndexes();
  (notifyUser as jest.Mock).mockClear();
  accountId = String((await CrmAccount.create({ taskflowOrganizationId: orgOid, name: 'Northwind', ownerId: owner }))._id);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('subscription changes, timing, usage and notices (AUT-152)', () => {
  it('bills seats as the quantity with the service period, in advance', async () => {
    const sub = await createSubscription(org, { accountId, name: 'Seats', startDate: '2026-04-01', seats: 3, unitPrice: 50, currency: 'INR' });
    const inv = await generateSubscriptionInvoice(String(sub!._id), org, String(user));
    expect(inv!.lines[0]).toMatchObject({ quantity: 3, unitPrice: 50, amount: 150 });
    expect([ymd(inv!.lines[0].periodStart), ymd(inv!.lines[0].periodEnd)]).toEqual(['2026-04-01', '2026-04-30']);
    expect(ymd((await BillingSubscription.findById(sub!._id).lean())!.nextBillingDate)).toBe('2026-05-01');
  });

  it('in arrears the first invoice comes after the first period and bills it', async () => {
    const sub = await createSubscription(org, { accountId, name: 'Arrears', startDate: '2026-04-01', amount: 300, billingTiming: 'arrears', currency: 'INR' });
    expect(ymd(sub!.nextBillingDate)).toBe('2026-05-01');
    const inv = await generateSubscriptionInvoice(String(sub!._id), org);
    expect([ymd(inv!.servicePeriodStart), ymd(inv!.servicePeriodEnd)]).toEqual(['2026-04-01', '2026-04-30']);
  });

  it('a mid-cycle seat change adds a prorated charge to the next invoice', async () => {
    const sub = await createSubscription(org, { accountId, name: 'Seats', startDate: '2026-04-01', seats: 2, unitPrice: 150, currency: 'INR' });
    await generateSubscriptionInvoice(String(sub!._id), org); // April billed in advance
    const preview = await changeSubscription(String(sub!._id), org, { seats: 3, effectiveDate: '2026-04-21', preview: true });
    expect(preview.proration).toMatchObject({ amount: 50, days: 10 });
    expect((await BillingSubscription.findById(sub!._id).lean())!.seats).toBe(2);

    const changed = await changeSubscription(String(sub!._id), org, { seats: 3, effectiveDate: '2026-04-21' }, String(user));
    expect(changed.subscription).toMatchObject({ seats: 3, amount: 450 });
    const may = await generateSubscriptionInvoice(String(sub!._id), org);
    expect(may!.lines.map((l) => [l.sourceType, l.amount])).toEqual([['subscription', 450], ['adjustment', 50]]);
    expect(may!.total).toBe(500);

    // Deleting that draft puts the charge back for the next one.
    await deleteInvoice(String(may!._id), org, String(user));
    const pending = (await BillingSubscription.findById(sub!._id).lean())!.pendingAdjustments!;
    expect(pending.filter((a) => !a.invoiceId)).toHaveLength(1);
  });

  it('can invoice a charge now; a credit waits for the next invoice', async () => {
    const sub = await createSubscription(org, { accountId, name: 'Plan', startDate: '2026-04-01', amount: 300, currency: 'INR' });
    await generateSubscriptionInvoice(String(sub!._id), org);
    const up = await changeSubscription(String(sub!._id), org, { amount: 600, effectiveDate: '2026-04-16', prorate: 'invoice_now' });
    expect(up.settledOn).toBe('invoice_now');
    expect((up.invoice as { total: number }).total).toBe(150);
    const down = await changeSubscription(String(sub!._id), org, { amount: 300, effectiveDate: '2026-04-16', prorate: 'invoice_now' });
    expect(down).toMatchObject({ settledOn: 'next_invoice', invoice: null });
    expect(down.proration!.amount).toBe(-150);
    const none = await changeSubscription(String(sub!._id), org, { amount: 900, prorate: 'none' });
    expect(none.proration).toBeNull();
  });

  it('pulls in time and tickets over what is included for the period just ended', async () => {
    const project = await Project.create({ name: 'Support', key: 'SUP', lead: user, taskflowOrganizationId: orgOid });
    const issue = await Issue.create({ title: 'Work', reporter: user, project: project._id });
    await WorkLog.create({ issue: issue._id, author: user, minutesSpent: 12 * 60, date: d('2026-04-10') });
    await WorkLog.create({ issue: issue._id, author: user, minutesSpent: 60, date: d('2026-05-02') });
    for (let i = 0; i < 4; i++) {
      await ServiceTicket.collection.insertOne({ taskflowOrganizationId: orgOid, accountId: new mongoose.Types.ObjectId(accountId), subject: `T${i}`, createdAt: d('2026-04-05') });
    }
    const sub = await createSubscription(org, {
      accountId, name: 'Retainer', startDate: '2026-04-01', nextBillingDate: '2026-05-01', amount: 1000, currency: 'INR',
      usage: { projectIds: [String(project._id)], hourlyRate: 40, includedHours: 10, ticketRate: 25, includedTickets: 3 },
    });
    const inv = await generateSubscriptionInvoice(String(sub!._id), org);
    const usage = inv!.lines.filter((l) => l.sourceType === 'usage');
    expect(usage.map((l) => [l.quantity, l.unitPrice, l.amount])).toEqual([[2, 40, 80], [1, 25, 25]]);
    expect(await WorkLog.countDocuments({ invoiceId: inv!._id })).toBe(1);
  });

  it('tells the account owner before a subscription renews or ends', async () => {
    await updateBillingSettings(org, { renewalNoticeDays: 14 });
    const now = new Date();
    await createSubscription(org, { accountId, name: 'Annual', startDate: new Date(now.getTime() - 300 * DAY), nextBillingDate: new Date(now.getTime() + 10 * DAY), billingCycle: 'annual', amount: 1200, currency: 'INR' });
    await createSubscription(org, { accountId, name: 'Ending', startDate: new Date(now.getTime() - 20 * DAY), endDate: new Date(now.getTime() + 5 * DAY), amount: 100, currency: 'INR' });
    await createSubscription(org, { accountId, name: 'Later', startDate: new Date(now.getTime() - 300 * DAY), nextBillingDate: new Date(now.getTime() + 40 * DAY), billingCycle: 'annual', amount: 1200, currency: 'INR' });
    expect(await remindSubscriptionRenewals(now)).toBe(2);
    expect((notifyUser as jest.Mock).mock.calls.every(([p]) => String(p.userId) === String(owner))).toBe(true);
    expect(await remindSubscriptionRenewals(now)).toBe(0);
  });
});
