import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { registerSetupCheck } from '../core/setupRegistry';
import { describePaymentAccount } from './payments/paymentAccounts.service';

const B = TASK_FLOW_PERMISSIONS.TASKFLOW.BILLING;

/** AUT-249: the workspace's own payment account for invoice pay links. */
registerSetupCheck({
  id: 'billing.payments',
  module: 'billing',
  label: 'Online payments',
  link: '/billing/invoices',
  permissions: [B.PAYMENTS.MANAGE],
  async run(orgId) {
    const d = await describePaymentAccount(String(orgId), []);
    const a = d.account;
    if (!a) {
      return d.usingServerKeys
        ? { status: 'warning', message: 'Payments still go through the server’s own keys. Connect this workspace’s Razorpay or Stripe account in Billing.' }
        : { status: 'ok', message: 'Online payments are off; invoices have no pay link.' };
    }
    if (!a.hasWebhookSecret) return { status: 'missing', message: 'No webhook secret is saved, so online payments are not marked paid. Add it in Billing.' };
    if (a.mode === 'test') return { status: 'warning', message: 'The payment account is in test mode, so customers can’t really pay.' };
    return { status: 'ok' };
  },
});
