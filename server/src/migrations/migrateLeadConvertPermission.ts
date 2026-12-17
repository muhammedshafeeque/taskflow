import { splitPermissionOnce } from './splitPermission';

/** Converting a lead used to need only `lead.update`; it now has its own `lead.convert` (AUT-92). */
export const migrateLeadConvertPermissionIfNeeded = () => splitPermissionOnce('lead-convert-v1', 'taskflow.crm.lead.update', 'taskflow.crm.lead.convert');
