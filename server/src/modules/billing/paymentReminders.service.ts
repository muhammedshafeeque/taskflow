/**
 * Payment reminders to customers (AUT-154). Billing settings hold a schedule of reminders by days from the due date
 * (for example 3 days before, then 1, 7 and 15 days after), each with its own subject and text. A reminder goes to
 * the account's billing contact with the invoice PDF and the payment link, is kept on the invoice, and raises
 * `invoice.reminder_sent`. Reminders can be paused for one invoice or for a whole account, for example during a dispute.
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

type Ws = string | null | undefined;
const DAY = 24 * 60 * 60 * 1000;
const r2 = (n: unknown) => Math.round((Number(n) || 0) * 100) / 100;

export type ReminderStep = { offsetDays: number; subject: string; body: string };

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
  const pr = (doc as { paymentReminders?: { enabled?: boolean; steps?: ReminderStep[] } } | null)?.paymentReminders;
  return {
    enabled: Boolean(pr?.enabled),
    steps: pr?.steps?.length ? [...pr.steps].sort((a, b) => a.offsetDays - b.offsetDays) : DEFAULT_REMINDER_STEPS,
    placeholders: REMINDER_PLACEHOLDERS,
  };
}

export async function saveReminderSettings(workspaceId: Ws, input: { enabled?: unknown; steps?: unknown }, actorUserId?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const $set: Record<string, unknown> = {};
  if (input.enabled !== undefined) $set['paymentReminders.enabled'] = input.enabled === true || input.enabled === 'true';
  if (input.steps !== undefined) {
    if (!Array.isArray(input.steps) || input.steps.length > 8) throw new ApiError(400, 'Give up to 8 reminders');
    const steps: ReminderStep[] = input.steps.map((s) => {
      const st = s as Record<string, unknown>;
      const offsetDays = Number(st.offsetDays);
      if (!Number.isInteger(offsetDays) || offsetDays < -60 || offsetDays > 180) throw new ApiError(400, 'Each reminder is between 60 days before and 180 days after the due date');
      const subject = String(st.subject ?? '').trim().slice(0, 200);
      const body = String(st.body ?? '').trim().slice(0, 3000);
      if (!subject || !body) throw new ApiError(400, 'Each reminder needs a subject and a message');
      return { offsetDays, subject, body };
    });
    if (new Set(steps.map((s) => s.offsetDays)).size !== steps.length) throw new ApiError(400, 'Two reminders are set for the same day');
    $set['paymentReminders.steps'] = steps.sort((a, b) => a.offsetDays - b.offsetDays);
  }
  if (Object.keys($set).length) {
    // A workspace saving for the first time has no paymentReminders yet: start it, so the dotted paths have a parent.
    await BillingSettings.updateOne({ taskflowOrganizationId: orgOid, paymentReminders: { $in: [null] } }, { $set: { paymentReminders: {} } });
    await BillingSettings.updateOne({ taskflowOrganizationId: orgOid }, { $set }, { upsert: true });
    logAudit({ userId: actorUserId, action: 'billing.settings.payment_reminders', resourceType: 'billing_settings', resourceId: String(orgOid), meta: { enabled: $set['paymentReminders.enabled'], steps: ($set['paymentReminders.steps'] as ReminderStep[] | undefined)?.map((s) => s.offsetDays) } });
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

/**
 * The reminder due now for an invoice, if any: the latest step whose day has come and that is later than any
 * reminder already sent. A workspace that turns reminders on gets one email per invoice, not every step it missed.
 */
export function dueReminderStep(dueDate: Date, steps: ReminderStep[], sentOffsets: number[], now = new Date()): ReminderStep | null {
  const last = sentOffsets.length ? Math.max(...sentOffsets) : -Infinity;
  const ready = steps.filter((s) => s.offsetDays > last && new Date(dueDate).getTime() + s.offsetDays * DAY <= now.getTime());
  return ready.length ? ready.reduce((a, b) => (b.offsetDays > a.offsetDays ? b : a)) : null;
}

function fill(text: string, values: Record<string, string>) {
  return text.replace(/\{(\w+)\}/g, (whole, key: string) => (key in values ? values[key] : whole));
}

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Sends one reminder now. Used by the hourly job; returns whom it went to, or why it didn't go. */
async function sendReminder(orgId: string, invoiceId: mongoose.Types.ObjectId, step: ReminderStep, now: Date): Promise<{ to?: string; skipped?: string }> {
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
    daysOverdue: String(Math.max(0, Math.floor((now.getTime() - due.getTime()) / DAY))),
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
  await sendCustomerEmail(to, subject, html, [{ filename: file.filename, content: file.pdf.toString('base64'), contentType: 'application/pdf', encoding: 'base64' }], await brandOf(orgId));
  const entry = { offsetDays: step.offsetDays, sentAt: now, to, subject };
  await BillingInvoice.updateOne({ _id: inv._id }, { $push: { remindersSent: entry } });
  logAudit({ action: 'billing.invoice.reminder_sent', resourceType: 'invoice', resourceId: String(inv._id), meta: { number: inv.number, to, offsetDays: step.offsetDays, balance } });
  emitWorkspaceEvent(orgId, 'invoice.reminder_sent', { invoiceId: String(inv._id), number: inv.number, status: inv.status, total: inv.total, amountPaid: inv.amountPaid ?? 0, balance, currency: inv.currency, dueDate: inv.dueDate ?? null, offsetDays: step.offsetDays, to });
  return { to };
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
    const { steps } = await getReminderSettings(orgOid);
    if (!steps.length) continue;
    const earliest = Math.min(...steps.map((s) => s.offsetDays));
    const pausedAccounts = await CrmAccount.find({ taskflowOrganizationId: orgOid, paymentRemindersPaused: { $ne: null } }).distinct('_id');
    const invoices = await BillingInvoice.find({
      taskflowOrganizationId: orgOid,
      status: { $in: ['sent', 'overdue'] },
      dueDate: { $ne: null, $lte: new Date(now.getTime() - earliest * DAY) },
      remindersPaused: null,
      ...(pausedAccounts.length ? { accountId: { $nin: pausedAccounts } } : {}),
    })
      .select('number dueDate total amountPaid amountCredited remindersSent createdBy taskflowOrganizationId')
      .limit(500)
      .lean();
    for (const inv of invoices) {
      if (r2(inv.total - (inv.amountPaid ?? 0) - (inv.amountCredited ?? 0)) <= 0) continue;
      const sentOffsets = (inv.remindersSent ?? []).map((r) => r.offsetDays);
      const step = dueReminderStep(inv.dueDate!, steps, sentOffsets, now);
      if (!step) continue;
      if (!(await deps.claim('invoice_payment_reminder', `${inv._id}:${step.offsetDays}`))) continue;
      try {
        const res = await sendReminder(String(orgOid), inv._id as mongoose.Types.ObjectId, step, now);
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
