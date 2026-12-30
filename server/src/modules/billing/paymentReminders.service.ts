/**
 * Payment reminders to customers (AUT-154). Billing settings hold a schedule of reminders by days from the due date
 * (for example 3 days before, then 1, 7 and 15 days after), each with its own subject and text. A reminder goes to
 * the account's billing contact with the invoice PDF and the payment link, is kept on the invoice, and raises
 * `invoice.reminder_sent`. Reminders can be paused for one invoice or for a whole account, for example during a dispute.
 *
 * AUT-312: reminders go out at a send hour set in billing settings, with days counted in the workspace's time zone. A
 * step can copy the account owner and the account's CC addresses, and "Send reminder now" on an invoice sends the
 * reminder due (or the first one) by hand.
 */
import { formatDateAs, workspaceDateFormat } from '../core/regional';
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { sendCustomerEmail } from '../../services/email.service';
import { logAudit } from '../auditLogs/logAudit';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { CoreCompanySettings } from '../core/models/coreCompanySettings.model';
import { CustomerOrg } from '../customer-portal/customer-org/customerOrg.model';
import { emitWorkspaceEvent } from '../webhooks/workspaceEvents';
import { BillingInvoice } from './models/billingInvoice.model';
import { BillingSettings } from './models/billingSettings.model';
import { brandOf } from '../core/brand';
import { User } from '../auth/user.model';
import { wallClock, zonedToUtc, zoneOr } from '../hrms/punchTime';

type Ws = string | null | undefined;
const DAY = 24 * 60 * 60 * 1000;
const r2 = (n: unknown) => Math.round((Number(n) || 0) * 100) / 100;

export type ReminderStep = { offsetDays: number; subject: string; body: string; copyOwner?: boolean; copyCc?: boolean };

/** Reminders go out from this hour of the day, in the workspace's time zone, unless billing settings say otherwise. */
export const DEFAULT_SEND_HOUR = 9;

/** The schedule a workspace starts with, until it saves its own. */
export const DEFAULT_REMINDER_STEPS: ReminderStep[] = [
  { offsetDays: -3, subject: 'Invoice {number} is due on {dueDate}', body: 'Hi {customer},\n\nThis is a reminder that invoice {number} for {balance} is due on {dueDate}.\n\nThank you,\n{company}' },
  { offsetDays: 1, subject: 'Invoice {number} was due yesterday', body: 'Hi {customer},\n\nInvoice {number} for {balance} was due on {dueDate}. If you have already paid, thank you, and please ignore this email.\n\n{company}' },
  { offsetDays: 7, subject: 'Invoice {number} is {daysOverdue} days overdue', body: 'Hi {customer},\n\nInvoice {number} for {balance} is now {daysOverdue} days past its due date of {dueDate}. Please arrange payment, or reply if there is a problem with the invoice.\n\n{company}' },
  { offsetDays: 15, subject: 'Second reminder: invoice {number} is overdue', body: 'Hi {customer},\n\nInvoice {number} for {balance} is {daysOverdue} days overdue. Please pay it as soon as you can, or reply to tell us when it will be paid.\n\n{company}' },
];

export const REMINDER_PLACEHOLDERS = ['customer', 'number', 'balance', 'total', 'dueDate', 'daysOverdue', 'payLink', 'company'] as const;

export async function getReminderSettings(orgOid: mongoose.Types.ObjectId) {
  const doc = await BillingSettings.findOne({ taskflowOrganizationId: orgOid }).select('paymentReminders').lean();
  const pr = (doc as { paymentReminders?: { enabled?: boolean; sendHour?: number; steps?: ReminderStep[] } } | null)?.paymentReminders;
  const company = await CoreCompanySettings.findOne({ taskflowOrganizationId: orgOid }).select('timezone').lean();
  return {
    enabled: Boolean(pr?.enabled),
    sendHour: Number.isInteger(pr?.sendHour) ? pr!.sendHour! : DEFAULT_SEND_HOUR,
    /** The zone the send hour and days are counted in: the company's, else the server's. */
    timeZone: zoneOr(company?.timezone),
    steps: (pr?.steps?.length ? [...pr.steps].sort((a, b) => a.offsetDays - b.offsetDays) : DEFAULT_REMINDER_STEPS).map((st) => ({
      offsetDays: st.offsetDays,
      subject: st.subject,
      body: st.body,
      copyOwner: Boolean(st.copyOwner),
      copyCc: Boolean(st.copyCc),
    })),
    placeholders: REMINDER_PLACEHOLDERS,
  };
}

export async function saveReminderSettings(workspaceId: Ws, input: { enabled?: unknown; sendHour?: unknown; steps?: unknown }, actorUserId?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const $set: Record<string, unknown> = {};
  if (input.enabled !== undefined) $set['paymentReminders.enabled'] = input.enabled === true || input.enabled === 'true';
  if (input.sendHour !== undefined) {
    const hour = Number(input.sendHour);
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new ApiError(400, 'The send hour is a whole hour from 0 to 23');
    $set['paymentReminders.sendHour'] = hour;
  }
  if (input.steps !== undefined) {
    if (!Array.isArray(input.steps) || input.steps.length > 8) throw new ApiError(400, 'Give up to 8 reminders');
    const steps: ReminderStep[] = input.steps.map((s) => {
      const st = s as Record<string, unknown>;
      const offsetDays = Number(st.offsetDays);
      if (!Number.isInteger(offsetDays) || offsetDays < -60 || offsetDays > 180) throw new ApiError(400, 'Each reminder is between 60 days before and 180 days after the due date');
      const subject = String(st.subject ?? '').trim().slice(0, 200);
      const body = String(st.body ?? '').trim().slice(0, 3000);
      if (!subject || !body) throw new ApiError(400, 'Each reminder needs a subject and a message');
      return { offsetDays, subject, body, copyOwner: st.copyOwner === true || st.copyOwner === 'true', copyCc: st.copyCc === true || st.copyCc === 'true' };
    });
    if (new Set(steps.map((s) => s.offsetDays)).size !== steps.length) throw new ApiError(400, 'Two reminders are set for the same day');
    $set['paymentReminders.steps'] = steps.sort((a, b) => a.offsetDays - b.offsetDays);
  }
  if (Object.keys($set).length) {
    // A workspace saving for the first time has no paymentReminders yet: start it, so the dotted paths have a parent.
    await BillingSettings.updateOne({ taskflowOrganizationId: orgOid, paymentReminders: { $in: [null] } }, { $set: { paymentReminders: {} } });
    await BillingSettings.updateOne({ taskflowOrganizationId: orgOid }, { $set }, { upsert: true });
    logAudit({ userId: actorUserId, action: 'billing.settings.payment_reminders', resourceType: 'billing_settings', resourceId: String(orgOid), meta: { enabled: $set['paymentReminders.enabled'], sendHour: $set['paymentReminders.sendHour'], steps: ($set['paymentReminders.steps'] as ReminderStep[] | undefined)?.map((s) => s.offsetDays) } });
  }
  return getReminderSettings(orgOid);
}

function pauseValue(paused: unknown, reason: unknown, actorUserId?: string) {
  if (paused === false || paused === 'false') return null;
  const why = String(reason ?? '').trim();
  if (!why) throw new ApiError(400, 'Say why reminders are paused, for example an open dispute');
  return { at: new Date(), reason: why.slice(0, 500), ...(actorUserId && mongoose.isValidObjectId(actorUserId) ? { by: new mongoose.Types.ObjectId(actorUserId) } : {}) };
}

/** Pause or resume reminders for one invoice. */
export async function setInvoiceRemindersPaused(id: string, workspaceId: Ws, input: { paused?: unknown; reason?: unknown }, actorUserId?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Invoice not found');
  const value = pauseValue(input.paused, input.reason, actorUserId);
  const inv = await BillingInvoice.findOneAndUpdate({ _id: id, taskflowOrganizationId: orgOid }, value ? { $set: { remindersPaused: value } } : { $unset: { remindersPaused: 1 } }, { new: true }).lean();
  if (!inv) throw new ApiError(404, 'Invoice not found');
  logAudit({ userId: actorUserId, action: value ? 'billing.invoice.reminders_paused' : 'billing.invoice.reminders_resumed', resourceType: 'invoice', resourceId: id, meta: { number: inv.number, reason: value?.reason } });
  return { remindersPaused: inv.remindersPaused ?? null, remindersSent: inv.remindersSent ?? [] };
}

/** Pause or resume reminders for every invoice of an account. */
export async function setAccountRemindersPaused(accountId: string, workspaceId: Ws, input: { paused?: unknown; reason?: unknown }, actorUserId?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  if (!mongoose.isValidObjectId(accountId)) throw new ApiError(404, 'Account not found');
  const value = pauseValue(input.paused, input.reason, actorUserId);
  const acct = await CrmAccount.findOneAndUpdate({ _id: accountId, taskflowOrganizationId: orgOid }, value ? { $set: { paymentRemindersPaused: value } } : { $unset: { paymentRemindersPaused: 1 } }, { new: true }).lean();
  if (!acct) throw new ApiError(404, 'Account not found');
  logAudit({ userId: actorUserId, action: value ? 'crm.account.reminders_paused' : 'crm.account.reminders_resumed', resourceType: 'crm_account', resourceId: accountId, meta: { name: acct.name, reason: value?.reason } });
  return { paymentRemindersPaused: acct.paymentRemindersPaused ?? null };
}

/** Who gets the reminder: the account's billing email, else the portal company's contact. */
async function recipientOf(inv: { accountId?: unknown; customerOrgId?: unknown }, acct: { billingEmail?: string; customerOrgId?: unknown } | null) {
  if (acct?.billingEmail) return acct.billingEmail;
  const orgId = inv.customerOrgId ?? acct?.customerOrgId;
  if (!orgId) return '';
  return (await CustomerOrg.findById(orgId).select('contactEmail').lean())?.contactEmail ?? '';
}

/** The calendar day of a due date (stored as midnight UTC of that day) plus some days, as YYYY-MM-DD. */
const dayPlus = (due: Date, days: number) => new Date(Date.UTC(due.getUTCFullYear(), due.getUTCMonth(), due.getUTCDate()) + days * DAY).toISOString().slice(0, 10);

export type SendClock = { timeZone?: string; sendHour?: number };

/** When a step's reminder may go out: its day, at the send hour, in the workspace's time zone (AUT-312). */
export function stepSendsAt(dueDate: Date, offsetDays: number, clock: SendClock = {}): Date {
  return zonedToUtc(dayPlus(new Date(dueDate), offsetDays), clock.sendHour ?? 0, 0, 0, clock.timeZone ?? 'UTC');
}

/** Whole days past the due date, counted on the workspace's calendar. */
export function daysPastDue(dueDate: Date, now: Date, timeZone = 'UTC'): number {
  const today = Date.parse(`${wallClock(now, timeZone).ymd}T00:00:00Z`);
  return Math.max(0, Math.round((today - Date.parse(`${dayPlus(new Date(dueDate), 0)}T00:00:00Z`)) / DAY));
}

/**
 * The reminder due now for an invoice, if any: the latest step whose day has come (at the send hour, in the
 * workspace's time zone) and that is later than any reminder already sent. A workspace that turns reminders on gets
 * one email per invoice, not every step it missed.
 */
export function dueReminderStep(dueDate: Date, steps: ReminderStep[], sentOffsets: number[], now = new Date(), clock: SendClock = {}): ReminderStep | null {
  const last = sentOffsets.length ? Math.max(...sentOffsets) : -Infinity;
  const ready = steps.filter((s) => s.offsetDays > last && stepSendsAt(dueDate, s.offsetDays, clock).getTime() <= now.getTime());
  return ready.length ? ready.reduce((a, b) => (b.offsetDays > a.offsetDays ? b : a)) : null;
}

/** Who gets a copy, apart from the billing contact: the account owner and the account's CC addresses, as the step says. */
async function copiesOf(step: ReminderStep, acct: { ownerId?: unknown; billingCc?: string[] } | null, to: string): Promise<string[]> {
  const out: string[] = [];
  if (step.copyOwner && acct?.ownerId) {
    const owner = await User.findById(acct.ownerId).select('email').lean();
    if (owner?.email) out.push(String(owner.email).toLowerCase());
  }
  if (step.copyCc) out.push(...(acct?.billingCc ?? []));
  return [...new Set(out)].filter((e) => e && e !== to.toLowerCase());
}

function fill(text: string, values: Record<string, string>) {
  return text.replace(/\{(\w+)\}/g, (whole, key: string) => (key in values ? values[key] : whole));
}

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Sends one reminder now, with its copies. Used by the hourly job and by Send reminder now; returns whom it went to, or why it didn't go. */
async function sendReminder(
  orgId: string,
  invoiceId: mongoose.Types.ObjectId,
  step: ReminderStep,
  now: Date,
  opts: { timeZone?: string; manual?: boolean; by?: string } = {}
): Promise<{ to?: string; cc?: string[]; skipped?: string }> {
  const orgOid = toOrgOid(orgId);
  const inv = await BillingInvoice.findById(invoiceId);
  if (!inv) return { skipped: 'gone' };
  const acct = inv.accountId ? await CrmAccount.findOne({ _id: inv.accountId, taskflowOrganizationId: orgOid }).lean() : null;
  const to = await recipientOf(inv, acct);
  if (!to) return { skipped: 'no billing email' };
  const balance = r2(inv.total - (inv.amountPaid ?? 0) - (inv.amountCredited ?? 0));
  const company = await CoreCompanySettings.findOne({ taskflowOrganizationId: orgOid }).select('companyName legalName').lean();
  let payLink = inv.paymentLink?.url && r2(inv.paymentLink.amount) === balance ? inv.paymentLink.url : '';
  if (!payLink) {
    try {
      const { createPaymentLink, paymentsStatus } = await import('./payments.service');
      if ((await paymentsStatus(orgId)).enabled) payLink = (await createPaymentLink(String(inv._id), orgId, to)).url;
    } catch {
      payLink = '';
    }
  }
  const { pdfMoney, buildInvoicePdf } = await import('./pdf/invoicePdf');
  const due = inv.dueDate ? new Date(inv.dueDate) : now;
  const values: Record<string, string> = {
    customer: acct?.name ?? 'there',
    number: inv.number,
    balance: pdfMoney(balance, inv.currency),
    total: pdfMoney(inv.total, inv.currency),
    dueDate: formatDateAs(due, await workspaceDateFormat(orgId)),
    daysOverdue: String(daysPastDue(due, now, opts.timeZone ?? 'UTC')),
    payLink: payLink || '',
    company: company?.legalName || company?.companyName || '',
  };
  const subject = fill(step.subject, values).slice(0, 250);
  const text = fill(step.body, values);
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px">${escapeHtml(text).replace(/\n/g, '<br>')}${
    payLink && !step.body.includes('{payLink}')
      ? `<p><a href="${escapeHtml(payLink)}" style="display:inline-block;padding:10px 16px;background:#4f46e5;color:#fff;border-radius:6px;text-decoration:none">Pay ${escapeHtml(values.balance)} online</a></p>`
      : ''
  }</div>`;
  const file = await buildInvoicePdf(orgOid, String(inv._id));
  const attachments = [{ filename: file.filename, content: file.pdf.toString('base64'), contentType: 'application/pdf', encoding: 'base64' as const }];
  const brand = await brandOf(orgId);
  await sendCustomerEmail(to, subject, html, attachments, brand);
  // Copies go as their own emails, so the customer's address list stays as it was (AUT-312). A copy that fails is
  // logged and doesn't stop the reminder, which has already gone.
  const cc: string[] = [];
  for (const addr of await copiesOf(step, acct as { ownerId?: unknown; billingCc?: string[] } | null, to)) {
    try {
      await sendCustomerEmail(addr, `Copy: ${subject}`.slice(0, 250), `<p style="font-family:Arial,sans-serif;font-size:12px;color:#64748b">A copy of the payment reminder sent to ${escapeHtml(to)}.</p>${html}`, attachments, brand);
      cc.push(addr);
    } catch (err) {
      console.error('[billing] payment reminder copy failed', String(inv._id), addr, err);
    }
  }
  const by = opts.by && mongoose.isValidObjectId(opts.by) ? new mongoose.Types.ObjectId(opts.by) : undefined;
  const entry = { offsetDays: step.offsetDays, sentAt: now, to, subject, ...(cc.length ? { cc } : {}), ...(opts.manual ? { manual: true, ...(by ? { by } : {}) } : {}) };
  await BillingInvoice.updateOne({ _id: inv._id }, { $push: { remindersSent: entry } });
  logAudit({ userId: opts.by, action: 'billing.invoice.reminder_sent', resourceType: 'invoice', resourceId: String(inv._id), meta: { number: inv.number, to, cc, offsetDays: step.offsetDays, balance, manual: Boolean(opts.manual) } });
  emitWorkspaceEvent(orgId, 'invoice.reminder_sent', { invoiceId: String(inv._id), number: inv.number, status: inv.status, total: inv.total, amountPaid: inv.amountPaid ?? 0, balance, currency: inv.currency, dueDate: inv.dueDate ?? null, offsetDays: step.offsetDays, to, cc, manual: Boolean(opts.manual) });
  return { to, cc };
}

/**
 * The hourly job: for every workspace with reminders on, each sent or overdue invoice with a balance, a due date and
 * no pause (on the invoice or its account) gets the reminder that is due. Each step is claimed once, so two servers
 * never send the same reminder.
 */
export async function runPaymentReminders(now = new Date(), deps: { claim: (kind: string, key: string) => Promise<boolean>; release?: (kind: string, key: string) => Promise<void>; notifyNoEmail?: (inv: { _id: unknown; number: string; createdBy?: unknown; taskflowOrganizationId: unknown }) => Promise<void> }) {
  const orgs = await BillingSettings.find({ 'paymentReminders.enabled': true }).select('taskflowOrganizationId').lean();
  let sent = 0;
  for (const o of orgs) {
    const orgOid = o.taskflowOrganizationId as mongoose.Types.ObjectId;
    const { steps, sendHour, timeZone } = await getReminderSettings(orgOid);
    if (!steps.length) continue;
    const clock = { sendHour, timeZone };
    const earliest = Math.min(...steps.map((s) => s.offsetDays));
    const pausedAccounts = await CrmAccount.find({ taskflowOrganizationId: orgOid, paymentRemindersPaused: { $ne: null } }).distinct('_id');
    const invoices = await BillingInvoice.find({
      taskflowOrganizationId: orgOid,
      status: { $in: ['sent', 'overdue'] },
      // A day's slack: the workspace's calendar can be up to 14 hours ahead of UTC.
      dueDate: { $ne: null, $lte: new Date(now.getTime() - (earliest - 1) * DAY) },
      remindersPaused: null,
      ...(pausedAccounts.length ? { accountId: { $nin: pausedAccounts } } : {}),
    })
      .select('number dueDate total amountPaid amountCredited remindersSent createdBy taskflowOrganizationId')
      .limit(500)
      .lean();
    for (const inv of invoices) {
      if (r2(inv.total - (inv.amountPaid ?? 0) - (inv.amountCredited ?? 0)) <= 0) continue;
      const sentOffsets = (inv.remindersSent ?? []).map((r) => r.offsetDays);
      const step = dueReminderStep(inv.dueDate!, steps, sentOffsets, now, clock);
      if (!step) continue;
      if (!(await deps.claim('invoice_payment_reminder', `${inv._id}:${step.offsetDays}`))) continue;
      try {
        const res = await sendReminder(String(orgOid), inv._id as mongoose.Types.ObjectId, step, now, { timeZone });
        if (res.to) sent++;
        else if (res.skipped === 'no billing email' && deps.notifyNoEmail && (await deps.claim('invoice_reminder_no_email', String(inv._id)))) await deps.notifyNoEmail(inv);
      } catch (err) {
        // Let the next run try again rather than lose this reminder.
        await deps.release?.('invoice_payment_reminder', `${inv._id}:${step.offsetDays}`);
        console.error('[billing] payment reminder failed', String(inv._id), err);
      }
    }
  }
  return sent;
}

/**
 * Send reminder now, from the invoice page (AUT-312): the same email as the schedule's, with the step whose day has
 * come (or the first step, before then, or the one asked for). Kept on the invoice as sent by hand. Refused while
 * reminders are paused for the invoice or its account, and within 5 minutes of the last reminder, so a second click
 * doesn't email the customer twice.
 */
export async function sendReminderNow(id: string, workspaceId: Ws, input: { offsetDays?: unknown }, actorUserId?: string, now = new Date()) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Invoice not found');
  const inv = await BillingInvoice.findOne({ _id: id, taskflowOrganizationId: orgOid }).lean();
  if (!inv) throw new ApiError(404, 'Invoice not found');
  if (!['sent', 'overdue'].includes(inv.status)) throw new ApiError(400, `A reminder can only go for a sent or overdue invoice; this one is ${inv.status}`);
  if (r2(inv.total - (inv.amountPaid ?? 0) - (inv.amountCredited ?? 0)) <= 0) throw new ApiError(400, 'Nothing is left to pay on this invoice');
  if (inv.remindersPaused) throw new ApiError(400, 'Reminders are paused for this invoice. Resume them first');
  const acct = inv.accountId ? await CrmAccount.findOne({ _id: inv.accountId, taskflowOrganizationId: orgOid }).select('paymentRemindersPaused').lean() : null;
  if (acct?.paymentRemindersPaused) throw new ApiError(400, "Reminders are paused for this customer. Resume them on the customer's account first");
  const lastSent = Math.max(0, ...(inv.remindersSent ?? []).map((r) => new Date(r.sentAt).getTime()));
  if (now.getTime() - lastSent < 5 * 60 * 1000) throw new ApiError(429, 'A reminder went out for this invoice in the last 5 minutes');

  const { steps, timeZone } = await getReminderSettings(orgOid);
  if (!steps.length) throw new ApiError(400, 'Set up payment reminders in billing settings first');
  let step: ReminderStep | undefined;
  if (input.offsetDays !== undefined && input.offsetDays !== null && input.offsetDays !== '') {
    step = steps.find((s) => s.offsetDays === Number(input.offsetDays));
    if (!step) throw new ApiError(400, 'No reminder is set for that day');
  } else {
    const due = inv.dueDate ? new Date(inv.dueDate) : now;
    const ready = steps.filter((s) => stepSendsAt(due, s.offsetDays, { sendHour: 0, timeZone }).getTime() <= now.getTime());
    step = ready.length ? ready[ready.length - 1] : steps[0];
  }
  const res = await sendReminder(orgId, inv._id as mongoose.Types.ObjectId, step, now, { timeZone, manual: true, by: actorUserId });
  if (!res.to) throw new ApiError(400, "This customer has no billing email. Add one on the customer's account");
  const updated = await BillingInvoice.findById(inv._id).select('remindersSent remindersPaused').lean();
  return { remindersPaused: updated?.remindersPaused ?? null, remindersSent: updated?.remindersSent ?? [] };
}
