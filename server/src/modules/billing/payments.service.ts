import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { BillingInvoice } from './models/billingInvoice.model';
import { recordPayment } from './billing.service';
import { appLink } from '../../config/links';
import { env } from '../../config/env';
import { logAudit } from '../auditLogs/logAudit';
import { usersWithPermission } from '../auth/usersWithPermission';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { PROVIDERS, fromMinorUnits, toMinorUnits, type PaidEvent } from './payments/providers';
import { accountById, accountByWebhookId, activeAccount, envAccount, paymentsStatus, type ResolvedAccount } from './payments/paymentAccounts.service';

/**
 * Online payment links for invoices, through the workspace's own payment account (AUT-249): Razorpay payment links
 * or Stripe Checkout. Payments are confirmed only by webhooks signed with that account's secret, never by the
 * browser redirect, and only for that workspace's invoices.
 */
export { toMinorUnits, fromMinorUnits, paymentsStatus };

/**
 * `returnPath`: where the payer comes back to in the app, e.g. the invoice in the customer portal (AUT-153).
 * Defaults to the invoice in billing.
 */
export async function createPaymentLink(invoiceId: string, workspaceId: string | null | undefined, customerEmail?: string, returnPath?: string) {
  const orgId = requireWorkspaceId(workspaceId);
  const account = await activeAccount(orgId);
  if (!account) throw new ApiError(503, 'Online payments are not set up for this workspace. An admin can connect Razorpay or Stripe in Billing settings.');
  const invoice = await BillingInvoice.findOne({ _id: invoiceId, taskflowOrganizationId: toOrgOid(orgId) });
  if (!invoice) throw new ApiError(404, 'Invoice not found');
  if (invoice.status === 'void' || invoice.status === 'draft') {
    throw new ApiError(400, `Cannot request payment for a ${invoice.status} invoice — send it first.`);
  }
  // Credit notes lower what is left to pay, so the link never asks for more than is owed (AUT-153).
  const outstanding = Math.round((invoice.total - (invoice.amountPaid ?? 0) - (invoice.amountCredited ?? 0)) * 100) / 100;
  if (!(outstanding > 0)) throw new ApiError(400, 'Invoice is already paid');
  // The invoice's own currency, never a guess (AUT-249).
  if (!invoice.currency) throw new ApiError(400, 'The invoice has no currency, so a payment link can’t be made. Set its currency first.');
  const currency = invoice.currency.toUpperCase();

  // Reuse a still-valid link for the same amount, made with the same account.
  const sameAccount = String(invoice.paymentLink?.accountId ?? '') === String(account.accountId ?? '');
  if (invoice.paymentLink?.url && invoice.paymentLink.amount === outstanding && sameAccount) {
    const ageHours = (Date.now() - new Date(invoice.paymentLink.createdAt).getTime()) / 36e5;
    if (invoice.paymentLink.provider === 'razorpay' || ageHours < 23) return invoice.paymentLink;
  }

  const path = returnPath && /^\/[A-Za-z0-9/_-]*$/.test(returnPath) ? returnPath : `/billing/invoices/${invoice._id}`;
  const link = await PROVIDERS[account.provider].createLink(account.creds, {
    invoiceId: String(invoice._id),
    workspaceId: orgId,
    number: invoice.number,
    amountMinor: toMinorUnits(outstanding, currency),
    currency,
    customerEmail,
    returnUrl: appLink(path),
  });
  invoice.paymentLink = { provider: account.provider, ...link, amount: outstanding, currency, createdAt: new Date(), ...(account.accountId ? { accountId: account.accountId } : {}) };
  await invoice.save();
  return invoice.paymentLink;
}

/** Tell whoever manages invoices that a payment came in that could not be applied. */
async function tellFinance(workspaceId: string, title: string, body: string, invoiceId: string) {
  const people = await usersWithPermission(TASK_FLOW_PERMISSIONS.TASKFLOW.BILLING.INVOICE.MANAGE, workspaceId).catch(() => [] as string[]);
  await Promise.all(
    people.map((userId) =>
      notifyUser({ userId, eventKey: 'payment_problem', title, body, link: `/billing/invoices/${invoiceId}`, metadata: { invoiceId, workspaceId } }).catch(() => undefined)
    )
  );
}

/**
 * Apply a verified payment to its invoice: only an invoice of the account's own workspace, made with that account
 * (or with the old server keys), and only in the invoice's currency. Anything else is refused and finance is told.
 */
async function applyEvent(account: ResolvedAccount, event: PaidEvent): Promise<{ applied: boolean; reason?: string }> {
  if (!event) return { applied: false, reason: 'ignored' };
  if (event.workspaceId !== account.workspaceId || !mongoose.Types.ObjectId.isValid(event.invoiceId)) {
    // Signed by this account but naming another workspace: never touch it.
    logAudit({ userId: undefined, action: 'billing.payments.refused', resourceType: 'invoice', resourceId: event.invoiceId, meta: { workspaceId: account.workspaceId, reason: 'other_workspace', paymentRef: event.paymentRef } });
    return { applied: false, reason: 'other_workspace' };
  }
  const invoice = await BillingInvoice.findOne({ _id: event.invoiceId, taskflowOrganizationId: toOrgOid(account.workspaceId) }).select('currency paymentLink number').lean();
  if (!invoice) return { applied: false, reason: 'not_found' };
  const linkAccount = invoice.paymentLink?.accountId ? String(invoice.paymentLink.accountId) : null;
  if (linkAccount !== (account.accountId ? String(account.accountId) : null) && !(account.source === 'env' && !linkAccount)) {
    logAudit({ userId: undefined, action: 'billing.payments.refused', resourceType: 'invoice', resourceId: event.invoiceId, meta: { workspaceId: account.workspaceId, reason: 'other_account', paymentRef: event.paymentRef } });
    return { applied: false, reason: 'other_account' };
  }
  const invoiceCurrency = (invoice.currency ?? '').toUpperCase();
  if (!event.currency || event.currency !== invoiceCurrency) {
    logAudit({ userId: undefined, action: 'billing.payments.refused', resourceType: 'invoice', resourceId: event.invoiceId, meta: { workspaceId: account.workspaceId, reason: 'currency', paid: event.currency || 'none', expected: invoiceCurrency, paymentRef: event.paymentRef } });
    await tellFinance(
      account.workspaceId,
      `Payment for ${invoice.number} was not applied`,
      `A payment came in ${event.currency ? `in ${event.currency}` : 'without a currency'}, but the invoice is in ${invoiceCurrency || 'no currency'}. Check it with the payment provider and record it by hand.`,
      event.invoiceId
    );
    return { applied: false, reason: 'currency' };
  }
  // Claim the payment ref atomically so retried webhooks don't double-count.
  const claimed = await BillingInvoice.findOneAndUpdate(
    { _id: event.invoiceId, taskflowOrganizationId: toOrgOid(account.workspaceId), paymentRefs: { $ne: event.paymentRef } },
    { $push: { paymentRefs: event.paymentRef } }
  );
  if (!claimed) return { applied: false, reason: 'already_applied' };
  try {
    await recordPayment(event.invoiceId, account.workspaceId, { amount: fromMinorUnits(event.amountMinor, event.currency), method: 'gateway', reference: event.paymentRef }, undefined, undefined, 'gateway');
  } catch (err) {
    // An already-paid invoice rejects extra payments; keep the ref so we don't retry forever.
    console.error('[payments] recordPayment failed', event.invoiceId, err);
    return { applied: false, reason: 'record_failed' };
  }
  return { applied: true };
}

/** A webhook to a workspace account's own address (/api/webhooks/payments/account/:webhookId). */
export async function handleAccountWebhook(webhookId: string, rawBody: Buffer | undefined, header: (name: string) => string | undefined) {
  const account = await accountByWebhookId(webhookId);
  if (!account) throw new ApiError(404, 'Unknown payment webhook');
  const event = PROVIDERS[account.provider].readWebhook(account.creds, rawBody, header);
  return applyEvent(account, event);
}

/**
 * The old shared addresses (/api/webhooks/payments/razorpay and /stripe), signed with the server's own keys. They only
 * reach the workspace named in PAYMENTS_ENV_WORKSPACE_ID, until it moves to its own account.
 */
export async function handleServerKeyWebhook(provider: 'razorpay' | 'stripe', rawBody: Buffer | undefined, header: (name: string) => string | undefined) {
  const account = envAccount(env.paymentsEnv.workspaceId);
  if (!account || account.provider !== provider) throw new ApiError(503, 'Payments through the server keys are not set up');
  const event = PROVIDERS[provider].readWebhook(account.creds, rawBody, header);
  return applyEvent(account, event);
}

/** Kept for callers that resolve a link's account (e.g. to show which provider made it). */
export { accountById };
