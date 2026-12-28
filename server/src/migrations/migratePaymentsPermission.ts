import { splitPermissionOnce } from './splitPermission';

/**
 * AUT-249: connecting the online payment account has its own permission, `billing.payments.manage`. Roles that
 * manage invoices get it once, so nobody who could set up payments before is locked out.
 */
export const migratePaymentsPermissionIfNeeded = () =>
  splitPermissionOnce('billing-payments-manage-v1', 'taskflow.billing.invoice.manage', 'taskflow.billing.payments.manage');
