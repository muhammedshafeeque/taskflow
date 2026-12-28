/**
 * Seed base catalog data: currencies, countries and their states and regions (the standard lists),
 * TaskFlow system roles, and default customer-org roles.
 * Run: npm run seed
 */
import { ALL_CRM_PERMISSIONS, SALES_CRM_PERMISSIONS } from './salesRoleTemplate';
import { ACCESS_ROLE_TEMPLATES } from '../shared/constants/accessRoleTemplates';
import { connectDb, disconnectDb } from '../config/db';
import { loadDataSet } from '../modules/core/referenceData/registry';
import '../modules/core/referenceData/dataSets';
import { Role } from '../modules/roles/role.model';
import { CustomerOrg } from '../modules/customer-portal/customer-org/customerOrg.model';
import { CustomerRole } from '../modules/customer-portal/customer-role/customerRole.model';
import {
  ALL_CUSTOMER_PERMISSIONS,
  ALL_TASK_FLOW_PERMISSIONS,
  CUSTOMER_PERMISSIONS,
  TASK_FLOW_PERMISSIONS,
  flattenPermissions,
} from '../shared/constants/permissions';

async function seedTaskflowRoles() {
  const projectManagerPerms = [
    ...flattenPermissions(TASK_FLOW_PERMISSIONS.PROJECT as unknown as Record<string, unknown>),
    TASK_FLOW_PERMISSIONS.AUTH.USER.READ,
    TASK_FLOW_PERMISSIONS.AUTH.USER.LIST,
    ...flattenPermissions(TASK_FLOW_PERMISSIONS.TASKFLOW.MONITOR as unknown as Record<string, unknown>),
  ];
  const developerPerms = [
    TASK_FLOW_PERMISSIONS.PROJECT.PROJECT.READ,
    TASK_FLOW_PERMISSIONS.PROJECT.PROJECT.LIST,
    TASK_FLOW_PERMISSIONS.PROJECT.MEMBER.READ,
    ...flattenPermissions(TASK_FLOW_PERMISSIONS.TASKFLOW.MONITOR as unknown as Record<string, unknown>),
  ];
  const viewerPerms = [
    TASK_FLOW_PERMISSIONS.PROJECT.PROJECT.READ,
    TASK_FLOW_PERMISSIONS.PROJECT.PROJECT.LIST,
  ];
  const orgManagerPerms = [
    ...flattenPermissions(TASK_FLOW_PERMISSIONS.ORG as unknown as Record<string, unknown>),
    ...flattenPermissions(TASK_FLOW_PERMISSIONS.TASKFLOW.CORE as unknown as Record<string, unknown>),
  ];
  const coreReadPerms = [
    TASK_FLOW_PERMISSIONS.TASKFLOW.CORE.COMPANY.READ,
    TASK_FLOW_PERMISSIONS.TASKFLOW.CORE.CURRENCY.READ,
    TASK_FLOW_PERMISSIONS.TASKFLOW.CORE.EXCHANGE_RATE.READ,
  ];
  const salesPerms = [
    ...SALES_CRM_PERMISSIONS,
    ...coreReadPerms,
  ];
  const supportAgentPerms = [
    ...flattenPermissions(TASK_FLOW_PERMISSIONS.TASKFLOW.SERVICE as unknown as Record<string, unknown>),
    TASK_FLOW_PERMISSIONS.TASKFLOW.CRM.ACCOUNT.READ,
    TASK_FLOW_PERMISSIONS.TASKFLOW.CRM.ACCOUNT.LIST,
    TASK_FLOW_PERMISSIONS.TASKFLOW.CRM.CONTACT.READ,
    TASK_FLOW_PERMISSIONS.TASKFLOW.CRM.CONTACT.LIST,
    TASK_FLOW_PERMISSIONS.TASKFLOW.MAIL.MAILBOX.READ,
    TASK_FLOW_PERMISSIONS.TASKFLOW.MAIL.MESSAGE.READ,
  ];
  const crmAdminPerms = [
    ...ALL_CRM_PERMISSIONS,
    ...coreReadPerms,
    ...flattenPermissions(TASK_FLOW_PERMISSIONS.TASKFLOW.SERVICE as unknown as Record<string, unknown>),
    ...flattenPermissions(TASK_FLOW_PERMISSIONS.TASKFLOW.MAIL as unknown as Record<string, unknown>),
  ];

  const seeds: Array<{ code: string; name: string; permissions: string[]; isSystem: boolean }> = [
    { code: 'super_admin', name: 'Super Admin', permissions: [...ALL_TASK_FLOW_PERMISSIONS], isSystem: true },
    { code: 'project_manager', name: 'Project Manager', permissions: projectManagerPerms, isSystem: true },
    { code: 'developer', name: 'Developer', permissions: developerPerms, isSystem: true },
    { code: 'viewer', name: 'Viewer', permissions: viewerPerms, isSystem: true },
    { code: 'org_manager', name: 'Org Manager', permissions: orgManagerPerms, isSystem: true },
    { code: 'sales', name: 'Sales', permissions: salesPerms, isSystem: true },
    { code: 'account_manager', name: 'Account Manager', permissions: salesPerms, isSystem: true },
    { code: 'support_agent', name: 'Support Agent', permissions: supportAgentPerms, isSystem: true },
    { code: 'crm_admin', name: 'CRM Admin', permissions: crmAdminPerms, isSystem: true },
    ...ACCESS_ROLE_TEMPLATES.map(({ code, name, permissions }) => ({ code, name, permissions, isSystem: true })),
  ];

  for (const s of seeds) {
    await Role.findOneAndUpdate(
      { code: s.code },
      { $set: { name: s.name, permissions: s.permissions, isSystem: s.isSystem } },
      { upsert: true, new: true }
    );
  }
  console.log(`Roles: upserted ${seeds.length} TaskFlow system roles`);
}

async function seedOrgCustomerRoles() {
  const issueBlock = flattenPermissions(CUSTOMER_PERMISSIONS.ISSUE as unknown as Record<string, unknown>);
  const orgMemberPerms = [
    CUSTOMER_PERMISSIONS.PROJECT.PROJECT.READ,
    CUSTOMER_PERMISSIONS.PROJECT.PROJECT.LIST,
    ...issueBlock,
  ];
  const orgViewerPerms = [
    CUSTOMER_PERMISSIONS.PROJECT.PROJECT.READ,
    CUSTOMER_PERMISSIONS.PROJECT.PROJECT.LIST,
    CUSTOMER_PERMISSIONS.ISSUE.ISSUE.READ,
    CUSTOMER_PERMISSIONS.ISSUE.ISSUE.LIST,
  ];

  const orgs = await CustomerOrg.find().select('_id').lean();
  let count = 0;
  for (const org of orgs) {
    const templates: Array<{ name: string; permissions: string[]; isSystemRole: boolean }> = [
      { name: 'Org Admin', permissions: [...ALL_CUSTOMER_PERMISSIONS], isSystemRole: true },
      { name: 'Org Member', permissions: orgMemberPerms, isSystemRole: true },
      { name: 'Org Viewer', permissions: orgViewerPerms, isSystemRole: true },
    ];
    for (const t of templates) {
      await CustomerRole.findOneAndUpdate(
        { customerOrgId: org._id, name: t.name },
        {
          $set: { permissions: t.permissions, isSystemRole: t.isSystemRole },
          $setOnInsert: { name: t.name, isDefault: false },
        },
        { upsert: true, new: true }
      );
      count += 1;
    }
  }
  console.log(`Customer roles: upserted ${count} roles across ${orgs.length} orgs`);
}

async function main() {
  await connectDb();
  // Standard lists (AUT-256): the same loader as Core → Standard lists, so a seeded server and one loaded from the page match.
  for (const id of ['currencies', 'countries', 'regions']) {
    const r = await loadDataSet(id, { id: '', permissions: [] }, undefined, undefined, { skipPermission: true });
    console.log(`${id}: ${r.added} added, ${r.updated} updated, ${r.retired} retired`);
  }
  // Roles are company data: create them in Auth → Roles. Starter templates are opt-in.
  const withTemplates = process.argv.includes('--role-templates') || process.env.SEED_ROLE_TEMPLATES === 'true';
  if (withTemplates) {
    await seedTaskflowRoles();
    await seedOrgCustomerRoles();
  } else {
    console.log('Skipping role templates (run with --role-templates to add starter roles).');
  }
  await disconnectDb();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
