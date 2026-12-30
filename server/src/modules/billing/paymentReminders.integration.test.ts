/**
 * AUT-154: payment reminders go to the account's billing contact on the schedule in billing settings, with the
 * invoice PDF; each one is kept on the invoice and raises invoice.reminder_sent; an invoice or a whole account can be
 * paused; and a reminder is never sent twice.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Organization } from '../organizations/organization.model';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { sendCustomerEmail } from '../../services/email.service';
import { emitWorkspaceEvent } from '../webhooks/workspaceEvents';
import { BillingInvoice } from './models/billingInvoice.model';
import * as billing from './billing.service';
import * as reminders from './paymentReminders.service';
import { pdfText } from './pdf/pdfText.testUtil';
import { User } from '../auth/user.model';
import { updateAccount } from '../crm/accounts/accounts.service';
import { CoreCompanySettings } from '../core/models/coreCompanySettings.model';

jest.mock('../../services/email.service', () => {
  const fns: Record<string, unknown> = {};
  return new Proxy({}, { get: (_t, n) => (n === '__esModule' ? true : n === 'tfEmailWrap' ? (s: string) => s : (fns[String(n)] ??= jest.fn().mockResolvedValue(undefined))) });
});
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../webhooks/workspaceEvents', () => ({ ...jest.requireActual('../webhooks/workspaceEvents'), emitWorkspaceEvent: jest.fn() }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let org = '';
let accountId = '';
const userId = String(new mongoose.Types.ObjectId());
const DAY = 86_400_000;
const claimed = new Set<string>();
const deps = {
  claim: async (kind: string, key: string) => (claimed.has(`${kind}:${key}`) ? false : (claimed.add(`${kind}:${key}`), true)),
  release: async (kind: string, key: string) => void claimed.delete(`${kind}:${key}`),
  notifyNoEmail: jest.fn().mockResolvedValue(undefined),
};
const mail = () => sendCustomerEmail as unknown as jest.Mock;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  org = String((await Organization.create({ name: 'Northwind', slug: 'aut154', createdBy: new mongoose.Types.ObjectId() }))._id);
  accountId = String((await CrmAccount.create({ taskflowOrganizationId: org, name: 'Acme', billingEmail: 'ap@acme.test' }))._id);
});

afterAll(async () => {
  await flushAuditLogs();
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(() => mail().mockClear());

async function invoiceDue(dueInDays: number, account = accountId) {
  const inv = await billing.createInvoice(org, { accountId: account, lines: [{ description: 'Retainer', unitPrice: 1000 }], status: 'sent' }, userId);
  await BillingInvoice.updateOne({ _id: inv!._id }, { $set: { dueDate: new Date(Date.now() + dueInDays * DAY) } });
  return String(inv!._id);
}

describe('settings', () => {
  it('starts off, with a default schedule, and checks what is saved', async () => {
    const s = await reminders.getReminderSettings(new mongoose.Types.ObjectId(org));
    expect(s.enabled).toBe(false);
    expect(s.steps.map((x) => x.offsetDays)).toEqual([-3, 1, 7, 15]);
    await expect(reminders.saveReminderSettings(org, { steps: [{ offsetDays: 1, subject: 'a', body: 'b' }, { offsetDays: 1, subject: 'c', body: 'd' }] })).rejects.toThrow(/same day/);
    await expect(reminders.saveReminderSettings(org, { steps: [{ offsetDays: 500, subject: 'a', body: 'b' }] })).rejects.toThrow(/between/);
    await expect(reminders.saveReminderSettings(org, { steps: [{ offsetDays: 3, subject: '', body: 'b' }] })).rejects.toThrow(/subject/);
    const saved = await reminders.saveReminderSettings(org, { enabled: true }, userId);
    expect(saved).toMatchObject({ enabled: true });
  });

  it('picks the latest step that is due and later than what was sent', () => {
    const due = new Date('2026-12-10T00:00:00Z');
    const steps = reminders.DEFAULT_REMINDER_STEPS;
    expect(reminders.dueReminderStep(due, steps, [], new Date('2026-12-06T00:00:00Z'))).toBeNull();
    expect(reminders.dueReminderStep(due, steps, [], new Date('2026-12-07T01:00:00Z'))?.offsetDays).toBe(-3);
    // Turned on late: one email for the latest step, not every step that was missed.
    expect(reminders.dueReminderStep(due, steps, [], new Date('2026-12-20T00:00:00Z'))?.offsetDays).toBe(7);
    expect(reminders.dueReminderStep(due, steps, [7], new Date('2026-12-20T00:00:00Z'))).toBeNull();
    expect(reminders.dueReminderStep(due, steps, [7], new Date('2026-12-26T00:00:00Z'))?.offsetDays).toBe(15);
  });
});

describe('sending', () => {
  it('emails the billing contact with the PDF, keeps it on the invoice and raises the event, once', async () => {
    const id = await invoiceDue(-2); // two days overdue: the +1 step is due
    expect(await reminders.runPaymentReminders(new Date(), deps)).toBeGreaterThanOrEqual(1);
    const call = mail().mock.calls.find((c) => c[1].includes('was due yesterday'))!;
    expect(call[0]).toBe('ap@acme.test');
    expect(call[2]).toContain('Hi Acme');
    expect(call[3][0]).toMatchObject({ contentType: 'application/pdf' });
    expect(pdfText(Buffer.from(call[3][0].content, 'base64')).join('\n')).toContain('Retainer');
    const inv = (await BillingInvoice.findById(id).lean())!;
    expect(inv.remindersSent).toEqual([expect.objectContaining({ offsetDays: 1, to: 'ap@acme.test' })]);
    expect(emitWorkspaceEvent).toHaveBeenCalledWith(org, 'invoice.reminder_sent', expect.objectContaining({ invoiceId: id, offsetDays: 1 }));

    mail().mockClear();
    await reminders.runPaymentReminders(new Date(), deps);
    // Claimed once: the same reminder is never sent again.
    expect(mail().mock.calls.some((c) => String(c[1]).includes(inv.number))).toBe(false);
  });

  it('sends nothing for paid invoices, paused invoices or paused accounts', async () => {
    const paid = await invoiceDue(-2);
    await billing.recordPayment(paid, org, { amount: 1000 }, undefined, userId);
    const pausedInv = await invoiceDue(-2);
    await expect(reminders.setInvoiceRemindersPaused(pausedInv, org, { paused: true }, userId)).rejects.toThrow(/Say why/);
    await reminders.setInvoiceRemindersPaused(pausedInv, org, { paused: true, reason: 'Disputed line 2' }, userId);
    const other = String((await CrmAccount.create({ taskflowOrganizationId: org, name: 'Globex', billingEmail: 'ap@globex.test' }))._id);
    const pausedAcct = await invoiceDue(-2, other);
    await reminders.setAccountRemindersPaused(other, org, { paused: true, reason: 'Contract under review' }, userId);

    await reminders.runPaymentReminders(new Date(), deps);
    const numbers = await BillingInvoice.find({ _id: { $in: [paid, pausedInv, pausedAcct] } }).distinct('number');
    for (const n of numbers) expect(mail().mock.calls.some((c) => String(c[1]).includes(n))).toBe(false);

    // Resuming sends the reminder that is due.
    await reminders.setInvoiceRemindersPaused(pausedInv, org, { paused: false }, userId);
    await reminders.runPaymentReminders(new Date(), deps);
    const n = (await BillingInvoice.findById(pausedInv).lean())!.number;
    expect(mail().mock.calls.some((c) => String(c[1]).includes(n))).toBe(true);
  });

  it('tells the team once when the account has no billing email', async () => {
    const bare = String((await CrmAccount.create({ taskflowOrganizationId: org, name: 'Initech' }))._id);
    const id = await invoiceDue(-2, bare);
    await reminders.runPaymentReminders(new Date(), deps);
    await reminders.runPaymentReminders(new Date(Date.now() + 6 * DAY), deps);
    expect(deps.notifyNoEmail.mock.calls.filter((c) => String(c[0]._id) === id)).toHaveLength(1);
    expect((await BillingInvoice.findById(id).lean())!.remindersSent ?? []).toHaveLength(0);
  });

  it('tries again next time when the email fails', async () => {
    const id = await invoiceDue(-2);
    const n = (await BillingInvoice.findById(id).lean())!.number;
    mail().mockImplementation(async (_to: string, subject: string) => {
      if (subject.includes(n)) throw new Error('SMTP down');
    });
    await reminders.runPaymentReminders(new Date(), deps);
    expect((await BillingInvoice.findById(id).lean())!.remindersSent ?? []).toHaveLength(0);
    mail().mockResolvedValue(undefined);
    await reminders.runPaymentReminders(new Date(), deps);
    expect((await BillingInvoice.findById(id).lean())!.remindersSent).toHaveLength(1);
  });

  it('does nothing while reminders are off', async () => {
    await reminders.saveReminderSettings(org, { enabled: false }, userId);
    const id = await invoiceDue(-2);
    expect(await reminders.runPaymentReminders(new Date(), deps)).toBe(0);
    expect((await BillingInvoice.findById(id).lean())!.remindersSent ?? []).toHaveLength(0);
  });
});

describe('send hour, time zone, copies and Send reminder now (AUT-312)', () => {
  it('counts days and the send hour in the workspace time zone', () => {
    const due = new Date('2026-12-10T00:00:00Z');
    const clock = { timeZone: 'Asia/Kolkata', sendHour: 9 };
    // Day +1 at 9 AM in India is 3:30 AM UTC.
    expect(reminders.stepSendsAt(due, 1, clock).toISOString()).toBe('2026-12-11T03:30:00.000Z');
    expect(reminders.dueReminderStep(due, reminders.DEFAULT_REMINDER_STEPS, [-3], new Date('2026-12-11T03:29:00Z'), clock)).toBeNull();
    expect(reminders.dueReminderStep(due, reminders.DEFAULT_REMINDER_STEPS, [-3], new Date('2026-12-11T03:31:00Z'), clock)?.offsetDays).toBe(1);
    // 8 PM UTC on the 11th is already the 12th in India.
    expect(reminders.daysPastDue(due, new Date('2026-12-11T20:00:00Z'), 'Asia/Kolkata')).toBe(2);
    expect(reminders.daysPastDue(due, new Date('2026-12-11T20:00:00Z'), 'UTC')).toBe(1);
  });

  it('saves the send hour and copy choices, and reads the zone from company settings', async () => {
    await CoreCompanySettings.updateOne({ taskflowOrganizationId: org }, { $set: { timezone: 'Asia/Kolkata' } }, { upsert: true });
    await expect(reminders.saveReminderSettings(org, { sendHour: 24 })).rejects.toThrow(/0 to 23/);
    const steps = reminders.DEFAULT_REMINDER_STEPS.map((st) => ({ ...st, copyOwner: st.offsetDays === 1, copyCc: st.offsetDays === 1 }));
    const saved = await reminders.saveReminderSettings(org, { enabled: true, sendHour: 0, steps }, userId);
    expect(saved).toMatchObject({ enabled: true, sendHour: 0, timeZone: 'Asia/Kolkata' });
    expect(saved.steps.find((x) => x.offsetDays === 1)).toMatchObject({ copyOwner: true, copyCc: true });
    expect(saved.steps.find((x) => x.offsetDays === 7)).toMatchObject({ copyOwner: false, copyCc: false });
  });

  it('copies the account owner and the account CC addresses, each once and apart from the customer', async () => {
    const owner = await User.create({ name: 'Olive Owner', email: 'olive@northwind.test', password: 'x'.repeat(12) });
    const acct = String((await CrmAccount.create({ taskflowOrganizationId: org, name: 'Umbrella', billingEmail: 'ap@umbrella.test', ownerId: owner._id }))._id);
    await expect(updateAccount(acct, org, { billingCc: 'not-an-email' }, userId)).rejects.toThrow(/not an email/);
    await updateAccount(acct, org, { billingCc: 'Finance@Umbrella.test, ap@umbrella.test' }, userId);
    expect((await CrmAccount.findById(acct).lean())!.billingCc).toEqual(['finance@umbrella.test', 'ap@umbrella.test']);
    const id = await invoiceDue(-2, acct);
    await reminders.runPaymentReminders(new Date(), deps);
    const n = (await BillingInvoice.findById(id).lean())!.number;
    const to = mail().mock.calls.filter((c) => String(c[1]).includes(n)).map((c) => c[0]).sort();
    // The customer once; the owner and the finance address get a copy; ap@ isn't sent twice.
    expect(to).toEqual(['ap@umbrella.test', 'finance@umbrella.test', 'olive@northwind.test']);
    expect(mail().mock.calls.find((c) => c[0] === 'olive@northwind.test')![1]).toMatch(/^Copy: /);
    expect((await BillingInvoice.findById(id).lean())!.remindersSent).toEqual([
      expect.objectContaining({ offsetDays: 1, to: 'ap@umbrella.test', cc: ['olive@northwind.test', 'finance@umbrella.test'] }),
    ]);
  });

  it('sends a reminder by hand, kept on the invoice, and refuses a second click, a pause or a draft', async () => {
    const id = await invoiceDue(5); // not due yet: the first reminder (3 days before) is used
    const res = await reminders.sendReminderNow(id, org, {}, userId);
    expect(res.remindersSent).toEqual([expect.objectContaining({ offsetDays: -3, to: 'ap@acme.test', manual: true })]);
    expect(String(res.remindersSent[0].by)).toBe(userId);
    const n = (await BillingInvoice.findById(id).lean())!.number;
    expect(mail().mock.calls.some((c) => c[0] === 'ap@acme.test' && String(c[1]).includes(n))).toBe(true);
    await expect(reminders.sendReminderNow(id, org, {}, userId)).rejects.toMatchObject({ statusCode: 429 });
    // A chosen step, five minutes later.
    const later = new Date(Date.now() + 6 * 60 * 1000);
    expect((await reminders.sendReminderNow(id, org, { offsetDays: 7 }, userId, later)).remindersSent.map((r) => r.offsetDays)).toEqual([-3, 7]);
    await expect(reminders.sendReminderNow(id, org, { offsetDays: 2 }, userId, new Date(later.getTime() + 10 * 60 * 1000))).rejects.toThrow(/No reminder is set/);

    const paused = await invoiceDue(-2);
    await reminders.setInvoiceRemindersPaused(paused, org, { paused: true, reason: 'Disputed' }, userId);
    await expect(reminders.sendReminderNow(paused, org, {}, userId)).rejects.toThrow(/paused/);
    const draft = await billing.createInvoice(org, { accountId, lines: [{ description: 'Draft', unitPrice: 10 }] }, userId);
    await expect(reminders.sendReminderNow(String(draft!._id), org, {}, userId)).rejects.toThrow(/sent or overdue/);
  });
});
