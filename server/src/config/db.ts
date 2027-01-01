import mongoose from 'mongoose';
import { endOrphanBookings } from '../modules/resources/projectBookings';
import { keepAddedCurrencyDigitsFresh, loadAddedCurrencyDigits } from '../modules/core/referenceData/currencyDigitsCache';
import { migrateLifecycleIndexesIfNeeded } from '../migrations/migrateLifecycleIndexes';
import { env } from './env';
import { migrateNotificationSchemaIfNeeded } from '../migrations/migrateNotificationSchema';
import { migrateTaskNotificationEmailDefaultsIfNeeded } from '../migrations/migrateTaskNotificationEmailDefaults';
import { migrateFixVersionToArrayIfNeeded } from '../migrations/migrateFixVersionToArray';
import { migrateEmployeeChecklistTasksIfNeeded } from '../migrations/migrateEmployeeChecklistTasks';
import { migrateManagerChecklistTasksIfNeeded } from '../migrations/migrateManagerChecklistTasks';
import { migrateIssueRanksIfNeeded } from '../migrations/migrateIssueRanks';
import { migrateOrganizationTenancyIfNeeded } from '../migrations/migrateOrganizationTenancy';
import { migrateUserOAuthIndexesIfNeeded } from '../migrations/migrateUserOAuthIndexes';
import { migrateWorkspaceSettingsIfNeeded } from '../migrations/migrateWorkspaceSettings';
import { migrateExchangeRatesToBaseIfNeeded } from '../migrations/migrateExchangeRatesToBase';
import { migrateProjectMemberCommentPermissionsIfNeeded } from '../migrations/migrateProjectMemberCommentPermissions';
import { migrateProjectRolesToDesignationsIfNeeded } from '../migrations/migrateProjectRolesToDesignations';
import { migrateAttendanceDaysIfNeeded } from '../migrations/migrateAttendanceDays';
import { migrateCommissionApprovePermissionIfNeeded } from '../migrations/migrateCommissionApprovePermission';
import { migratePaymentsPermissionIfNeeded } from '../migrations/migratePaymentsPermission';
import { migrateSupportMailboxIfNeeded } from '../migrations/migrateSupportMailbox';
import { migrateQuoteTemplateIfNeeded } from '../migrations/migrateQuoteTemplate';
import { migrateSlaReviewIfNeeded } from '../migrations/migrateSlaReview';
import { migrateAiPermissionsIfNeeded } from '../migrations/migrateAiPermissions';
import { migratePermissionExceptionsIfNeeded } from '../migrations/migratePermissionExceptions';
import { migrateLeadConvertPermissionIfNeeded } from '../migrations/migrateLeadConvertPermission';
import { migrateExpenseApprovePermissionIfNeeded } from '../migrations/migrateExpenseApprovePermission';
import { migrateSalesRolePermissionsIfNeeded } from '../migrations/migrateSalesRolePermissions';
import { migrateJournalNumbersIfNeeded } from '../migrations/migrateJournalNumbers';
import { migrateCreditNoteNumbersIfNeeded } from '../migrations/migrateCreditNoteNumbers';
import { migrateVendorBillNumbersIfNeeded } from '../migrations/migrateVendorBillNumbers';
import { migrateBankMatchesIfNeeded } from '../migrations/migrateBankMatches';
import { migrateBillApprovePermissionIfNeeded } from '../migrations/migrateBillApprovePermission';
import { migrateContractScopesIfNeeded, migrateCrmScopesIfNeeded, migrateDataScopesIfNeeded, migrateIssueKeyIndexIfNeeded, migratePayrollApproveIfNeeded, migrateShiftManageIfNeeded, migrateEmployeeDocumentsIfNeeded, migrateTrainingRightsIfNeeded, migrateCaseRightsIfNeeded } from '../migrations/migrateDataScopes';
import '../modules/projects/projectDesignation.model';
import '../modules/organizations/organization.model';
import '../modules/organizations/organizationMember.model';
import '../modules/auth/user.model';
import { migrateStatusClosedFlagIfNeeded } from '../migrations/migrateStatusClosedFlag';

export async function connectDb(): Promise<void> {
  await mongoose.connect(env.mongodbUri);
  console.log('Connected to MongoDB');
  await migrateNotificationSchemaIfNeeded().catch((e) => console.error('[migrate] notifications failed:', e));
  await migrateTaskNotificationEmailDefaultsIfNeeded().catch((e) =>
    console.error('[migrate] task notification email defaults failed:', e)
  );
  await migrateFixVersionToArrayIfNeeded().catch((e) =>
    console.error('[migrate] fixVersion to array failed:', e)
  );
  await migrateOrganizationTenancyIfNeeded().catch((e) => console.error('[migrate] organizations failed:', e));
  await migrateUserOAuthIndexesIfNeeded().catch((e) => console.error('[migrate] users OAuth indexes failed:', e));
  await migrateWorkspaceSettingsIfNeeded().catch((e) => console.error('[migrate] workspace settings failed:', e));
  await migrateExchangeRatesToBaseIfNeeded().catch((e) => console.error('[migrate] exchange rates to base failed:', e));
  await migrateProjectMemberCommentPermissionsIfNeeded().catch((e) =>
    console.error('[migrate] project member comment permissions failed:', e)
  );
  await migrateAttendanceDaysIfNeeded().catch((e) => console.error('[migrate] attendance days failed:', e));
  await migrateSalesRolePermissionsIfNeeded().catch((e) => console.error('[migrate] sales role permissions failed:', e));
  await migrateDataScopesIfNeeded().catch((e) => console.error('[migrate] data scopes failed:', e));
  await migrateProjectRolesToDesignationsIfNeeded().catch((e) => console.error('[migrate] project roles to designations failed:', e));
  await loadAddedCurrencyDigits().catch((e) => console.error('[startup] added currency digits failed:', e));
  keepAddedCurrencyDigitsFresh();
  await endOrphanBookings().catch((e) => console.error('[startup] ending bookings of deleted projects failed:', e));
  await migrateLeadConvertPermissionIfNeeded().catch((e) => console.error('[migrate] lead convert failed:', e));
  await migrateCommissionApprovePermissionIfNeeded().catch((e) => console.error('[migrate] commission approve failed:', e));
  await migratePaymentsPermissionIfNeeded().catch((e) => console.error('[migrate] payments permission failed:', e));
  await migrateSupportMailboxIfNeeded().catch((e) => console.error('[migrate] support mailbox failed:', e));
  await migrateQuoteTemplateIfNeeded().catch((e) => console.error('[migrate] quote template failed:', e));
  await migrateSlaReviewIfNeeded().catch((e) => console.error('[migrate] SLA review failed:', e));
  await migrateCrmScopesIfNeeded().catch((e) => console.error('[migrate] CRM scopes failed:', e));
  await migrateContractScopesIfNeeded().catch((e) => console.error('[migrate] contract scopes failed:', e));
  await migratePayrollApproveIfNeeded().catch((e) => console.error('[migrate] payroll approve failed:', e));
  await migrateShiftManageIfNeeded().catch((e) => console.error('[migrate] shift manage failed:', e));
  await migrateEmployeeDocumentsIfNeeded().catch((e) => console.error('[migrate] employee documents failed:', e));
  await migrateTrainingRightsIfNeeded().catch((e) => console.error('[migrate] training failed:', e));
  await migrateLifecycleIndexesIfNeeded().catch((e) => console.error('[migrate] lifecycle indexes failed:', e));
  await migrateCaseRightsIfNeeded().catch((e) => console.error('[migrate] warnings and grievances failed:', e));
  await migrateIssueRanksIfNeeded().catch((e) => console.error('[migrate] issue ranks failed:', e));
  await migrateIssueKeyIndexIfNeeded().catch((e) => console.error('[migrate] issue key index failed:', e));
  await migrateEmployeeChecklistTasksIfNeeded().catch((e) => console.error('[migrate] employee checklist tasks failed:', e));
  await migrateManagerChecklistTasksIfNeeded().catch((e) => console.error('[migrate] manager checklist tasks failed:', e));
  await migrateExpenseApprovePermissionIfNeeded().catch((e) => console.error('[migrate] expense approve permission failed:', e));
  await migrateBillApprovePermissionIfNeeded().catch((e) => console.error('[migrate] bill approve permission failed:', e));
  await migrateJournalNumbersIfNeeded().catch((e) => console.error('[migrate] journal numbers failed:', e));
  await migrateCreditNoteNumbersIfNeeded().catch((e) => console.error('[migrate] credit note numbers failed:', e));
  await migrateVendorBillNumbersIfNeeded().catch((e) => console.error('[migrate] vendor bill numbers failed:', e));
  await migrateBankMatchesIfNeeded().catch((e) => console.error('[migrate] bank matches failed:', e));
  await migrateAiPermissionsIfNeeded().catch((e) => console.error('[migrate] AI permissions failed:', e));
  await migrateStatusClosedFlagIfNeeded().catch((e) => console.error('[migrate] status closed flag failed:', e));
  // After the ones that can add exceptions.
  await migratePermissionExceptionsIfNeeded().catch((e) => console.error('[migrate] permission exceptions failed:', e));
}

export async function disconnectDb(): Promise<void> {
  await mongoose.disconnect();
}
