import { splitPermissionOnce } from './splitPermission';

/** Approving commission used to need only `commission.manage`; it now has its own `commission.approve` (AUT-96). */
export const migrateCommissionApprovePermissionIfNeeded = () =>
  splitPermissionOnce('commission-approve-v1', 'taskflow.crm.commission.manage', 'taskflow.crm.commission.approve');
