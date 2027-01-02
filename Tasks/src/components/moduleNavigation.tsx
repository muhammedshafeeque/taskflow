import type { ReactNode } from 'react';
import { canAny } from '../utils/moduleAccess';
import {
  DashboardIcon,
  InboxIcon,
  ProjectsIcon,
  UsersIcon,
  RolesIcon,
  IssuesIcon,
  DocsIcon,
  SettingsIcon,
  AppHubSettingsIcon,
  ShieldIcon,
  TimesheetIcon,
  PackageIcon,
  BoardsIcon,
  GanttIcon,
} from './icons/NavigationIcons';
import { APP_NAME } from '../brand';
import { canUseSelfService, visibleMyPages, type MyPageGroup } from '../pages/me/myWorkspacePages';

export interface NavItem {
  to: string;
  label: string;
  icon: ReactNode;
  end?: boolean;
  /** A heading the sidebar shows above the first item of each group (AUT-404). */
  group?: string;
}

type NavUser = {
  mustChangePassword?: boolean;
  permissions?: string[];
  role?: string;
  userType?: string;
} | null;

/** Super admins see all matching nav entries; others need at least one matching permission. */
function allow(user: NavUser, ...required: string[]) {
  return canAny(user, ...required);
}

/**
 * Project Management — delivery first, then time, then insights, then admin.
 *
 * Dashboard / Projects / Issues are membership-scoped on the API. Non-admins who
 * can open the PM shell often lack global `project.project.list`, which previously
 * left the sidebar empty — always show these core links for authenticated users.
 */
export function buildPmNav(user: NavUser): NavItem[] {
  if (!user) return [];
  const nav: NavItem[] = [];

  nav.push({ to: '/dashboard', label: 'Dashboard', icon: <DashboardIcon />, end: true });
  nav.push({ to: '/projects', label: 'Projects', icon: <ProjectsIcon /> });
  nav.push({ to: '/issues', label: 'All issues', icon: <IssuesIcon /> });
  // Docs access is decided per space, so the entry is shown to everyone in the module.
  nav.push({ to: '/docs', label: 'Docs', icon: <DocsIcon /> });
  nav.push({ to: '/meetings', label: 'Meeting notes', icon: <InboxIcon /> });
  nav.push({ to: '/timesheet', label: 'Timesheet', icon: <TimesheetIcon /> });

  if (allow(user, 'project.project.create', 'projects:create')) {
    nav.push({ to: '/project-templates', label: 'Templates', icon: <PackageIcon /> });
  }
  if (allow(user, 'project.designation.list', 'project.designation.create', 'project.designation.update')) {
    nav.push({ to: '/project-designation-templates', label: 'Designations', icon: <PackageIcon /> });
  }

  if (allow(user, 'taskflow.report.read', 'reports:view')) {
    nav.push({ to: '/estimates', label: 'Estimates', icon: <TimesheetIcon /> });
  }

  if (allow(user, 'taskflow.analytics.view', 'analytics:view')) {
    nav.push({ to: '/workload', label: 'Workload', icon: <TimesheetIcon /> });
  }
  if (
    allow(
      user,
      'taskflow.analytics.view',
      'analytics:view',
      'taskflow.report.read',
      'reports:view',
      'project.project.list',
      'projects:list'
    )
  ) {
    nav.push({ to: '/portfolio', label: 'Portfolio', icon: <ProjectsIcon /> });
  }
  if (allow(user, 'taskflow.analytics.view', 'analytics:view')) {
    nav.push({ to: '/performance-report', label: 'Performance', icon: <TimesheetIcon /> });
    nav.push({ to: '/analytics', label: 'Analytics', icon: <SettingsIcon /> });
  }
  if (allow(user, 'taskflow.report.read', 'reports:view')) {
    nav.push({ to: '/reports', label: 'Reports', icon: <SettingsIcon /> });
  }
  if (
    allow(
      user,
      'taskflow.analytics.view',
      'analytics:view',
      'taskflow.report.read',
      'reports:view',
      'project.project.list',
      'projects:list'
    )
  ) {
    nav.push({ to: '/defect-metrics', label: 'Defect metrics', icon: <IssuesIcon /> });
  }

  if (allow(user, 'taskflow.platform.executive.read')) {
    nav.push({ to: '/executive', label: 'Executive', icon: <DashboardIcon /> });
  }
  if (allow(user, 'taskflow.guard.finance', 'taskflow.guard.access', 'taskflow.guard.manage')) {
    nav.push({ to: '/guard', label: 'Control guard', icon: <ShieldIcon /> });
  }
  if (allow(user, 'taskflow.radar.read', 'taskflow.radar.manage', 'taskflow.platform.executive.read')) {
    nav.push({ to: '/radar', label: 'Risk radar', icon: <ShieldIcon /> });
  }
  if (allow(user, 'taskflow.platform.audit.read')) {
    nav.push({ to: '/audit-logs', label: 'Audit logs', icon: <SettingsIcon /> });
  }

  return nav;
}

/** Auth — users & roles */
export function buildAuthNav(user: NavUser): NavItem[] {
  const nav: NavItem[] = [];
  if (allow(user, 'auth.user.list', 'auth.user.create', 'users:list', 'users:invite')) {
    nav.push({ to: '/users', label: 'Users', icon: <UsersIcon />, end: true });
  }
  if (allow(user, 'auth.role.manage_all', 'roles:manage')) {
    nav.push({ to: '/roles', label: 'Roles', icon: <RolesIcon /> });
  }
  return nav;
}

/** CRM — pipeline order: lead → account → contact → deal → quote */
export function buildCrmNav(user: NavUser): NavItem[] {
  const nav: NavItem[] = [];
  if (!allow(user, 'taskflow.crm.account.list', 'taskflow.crm.report.read', 'taskflow.crm.lead.list', 'taskflow.crm.deal.list', 'taskflow.crm.commission.read', 'taskflow.crm.commission.manage', 'taskflow.crm.commission.approve', 'taskflow.mail.mailbox.read')) {
    return nav;
  }
  nav.push({ to: '/crm', label: 'Dashboard', icon: <DashboardIcon />, end: true });
  if (allow(user, 'taskflow.crm.lead.list', 'taskflow.crm.lead.create')) {
    nav.push({ to: '/crm/leads', label: 'Leads', icon: <IssuesIcon /> });
  }
  if (allow(user, 'taskflow.crm.account.list', 'taskflow.crm.account.create')) {
    nav.push({ to: '/crm/accounts', label: 'Accounts', icon: <ProjectsIcon /> });
  }
  if (allow(user, 'taskflow.crm.contact.list')) {
    nav.push({ to: '/crm/contacts', label: 'Contacts', icon: <UsersIcon /> });
  }
  if (allow(user, 'taskflow.crm.deal.list')) {
    nav.push({ to: '/crm/deals', label: 'Deals', icon: <PackageIcon /> });
  }
  if (allow(user, 'taskflow.crm.quote.list')) {
    nav.push({ to: '/crm/quotes', label: 'Quotes', icon: <SettingsIcon /> });
  }
  if (allow(user, 'taskflow.crm.campaign.list', 'taskflow.crm.campaign.create')) {
    nav.push({ to: '/crm/campaigns', label: 'Campaigns', icon: <InboxIcon /> });
  }
  if (allow(user, 'taskflow.crm.activity.list', 'taskflow.crm.activity.create')) {
    nav.push({ to: '/crm/follow-ups', label: 'Follow-ups', icon: <TimesheetIcon /> });
    nav.push({ to: '/crm/activities', label: 'Activities', icon: <TimesheetIcon /> });
  }
  if (allow(user, 'taskflow.crm.contract.list', 'taskflow.crm.contract.create')) {
    nav.push({ to: '/crm/contracts', label: 'Contracts', icon: <PackageIcon /> });
  }
  if (allow(user, 'taskflow.crm.commission.read', 'taskflow.crm.commission.manage', 'taskflow.crm.commission.approve')) {
    nav.push({ to: '/crm/commissions', label: 'Commissions', icon: <PackageIcon /> });
  }
  if (allow(user, 'taskflow.mail.mailbox.read', 'taskflow.mail.mailbox.manage')) {
    nav.push({ to: '/crm/email-sync', label: 'Email sync', icon: <InboxIcon /> });
  }
  if (allow(user, 'taskflow.crm.settings.manage')) {
    nav.push({ to: '/crm/settings', label: 'Settings', icon: <AppHubSettingsIcon /> });
  }
  return nav;
}

/** Service Desk */
export function buildServiceNav(user: NavUser): NavItem[] {
  const nav: NavItem[] = [];
  if (!allow(user, 'taskflow.service.ticket.list', 'taskflow.service.kb.read')) return nav;
  if (allow(user, 'taskflow.service.ticket.list')) {
    nav.push({ to: '/service', label: 'Dashboard', icon: <DashboardIcon />, end: true });
  }
  nav.push({ to: '/service/tickets', label: 'Tickets', icon: <IssuesIcon /> });
  if (allow(user, 'taskflow.service.sla.manage')) {
    nav.push({ to: '/service/sla', label: 'SLA policies', icon: <SettingsIcon /> });
  }
  nav.push({ to: '/service/kb', label: 'Knowledge base', icon: <SettingsIcon /> });
  if (allow(user, 'taskflow.service.ticket.update', 'taskflow.service.settings.manage')) {
    nav.push({ to: '/service/saved-replies', label: 'Saved replies', icon: <InboxIcon /> });
  }
  if (allow(user, 'taskflow.service.settings.manage')) {
    nav.push({ to: '/service/settings', label: 'Settings', icon: <AppHubSettingsIcon /> });
  }
  return nav;
}

/** Customer Portal admin */
export function buildPortalAdminNav(user: NavUser): NavItem[] {
  const nav: NavItem[] = [];
  if (
    allow(
      user,
      'taskflow.customer_portal.org.manage',
      'taskflow.customer_portal.org.view',
      'customers:manage',
      'customers:view'
    )
  ) {
    nav.push({ to: '/admin/customer-orgs', label: 'Organizations', icon: <UsersIcon />, end: true });
  }
  if (allow(user, 'taskflow.customer_portal.request.approve', 'customer-requests:approve')) {
    nav.push({ to: '/admin/customer-requests', label: 'Requests', icon: <IssuesIcon /> });
  }
  return nav;
}

/** Inbox notifications, and the profile area under the person's name. */
export function buildInboxNav(_user: NavUser): NavItem[] {
  return [
    { to: '/inbox', label: 'Inbox', icon: <InboxIcon />, end: true },
    { to: '/approvals', label: 'Approvals', icon: <IssuesIcon /> },
    { to: '/handovers', label: 'Handovers', icon: <BoardsIcon /> },
    // Self-service has its own module now (AUT-403); one link to it stays here.
    ...(canUseSelfService(_user) ? [{ to: '/me', label: 'My Workspace', icon: <UsersIcon /> }] : []),
    { to: '/employees/me', label: 'My 360', icon: <UsersIcon /> },
    { to: '/profile', label: 'Profile & security', icon: <SettingsIcon />, end: true },
    { to: '/profile/notifications', label: 'Preferences', icon: <SettingsIcon /> },
  ];
}

const MY_GROUP_ICONS: Record<MyPageGroup, () => ReactNode> = {
  'Time & leave': () => <TimesheetIcon />,
  'Pay & claims': () => <PackageIcon />,
  'My info': () => <UsersIcon />,
  Growth: () => <DashboardIcon />,
  'Company & help': () => <DocsIcon />,
  'My team': () => <UsersIcon />,
};

/**
 * My Workspace: an employee's own leave, attendance, pay and more (AUT-403), one page per link, grouped by task
 * (AUT-404). Pages the person may not open, and groups left empty, are not listed; My team only for managers.
 */
export function buildMyWorkspaceNav(user: NavUser, manages = false): NavItem[] {
  if (!canUseSelfService(user)) return [];
  return visibleMyPages(user, manages).map((p) => ({ to: `/me/${p.id}`, label: p.label, icon: p.group ? MY_GROUP_ICONS[p.group]() : <DashboardIcon />, group: p.group }));
}

/** HRMS — people lifecycle */
export function buildHrmsNav(user: NavUser): NavItem[] {
  const nav: NavItem[] = [];
  if (
    !allow(
      user,
      'taskflow.hr.dashboard.read',
      'taskflow.hr.employee.list',
      'taskflow.hr.designation.manage',
      'taskflow.hr.attendance.read',
      'taskflow.hr.leave.read',
      'taskflow.hr.payroll.read',
      'taskflow.hr.payroll.approve',
      'taskflow.hr.policy.manage',
      'taskflow.hr.shift.manage',
      'taskflow.hr.onboarding.read',
      'taskflow.hr.recruitment.read',
      'taskflow.hr.appraisal.read',
      'taskflow.hr.hiring_request.create',
      'taskflow.hr.hiring_request.approve',
      'taskflow.hr.document.read',
      'taskflow.hr.document.manage',
      'taskflow.hr.training.read',
      'taskflow.hr.training.manage',
      'taskflow.hr.discipline.read',
      'taskflow.hr.discipline.manage',
      'taskflow.hr.grievance.manage'
    )
  ) {
    return nav;
  }
  nav.push({ to: '/hrms', label: 'Dashboard', icon: <DashboardIcon />, end: true });
  if (allow(user, 'taskflow.hr.employee.list', 'taskflow.hr.employee.read', 'taskflow.hr.designation.manage')) {
    nav.push({ to: '/hrms/employees', label: 'Employees', icon: <UsersIcon /> });
  }
  // Org chart, headcount plan and people analytics (AUT-188).
  if (allow(user, 'taskflow.hr.employee.list', 'taskflow.hr.employee.read', 'taskflow.hr.dashboard.read')) {
    nav.push({ to: '/hrms/org-chart', label: 'Org chart', icon: <BoardsIcon /> });
  }
  if (allow(user, 'taskflow.hr.job_change.request', 'taskflow.hr.job_change.approve')) {
    nav.push({ to: '/hrms/job-changes', label: 'Job changes', icon: <UsersIcon /> });
  }
  if (allow(user, 'taskflow.hr.employee.list', 'taskflow.hr.employee.read', 'taskflow.hr.employee.update', 'taskflow.hr.job_change.request', 'taskflow.hr.job_change.approve')) {
    nav.push({ to: '/hrms/probation', label: 'Probation', icon: <UsersIcon /> });
  }
  if (allow(user, 'taskflow.hr.document.read', 'taskflow.hr.document.manage')) {
    nav.push({ to: '/hrms/documents', label: 'Documents', icon: <BoardsIcon /> });
  }
  if (allow(user, 'taskflow.hr.training.read', 'taskflow.hr.training.manage')) {
    nav.push({ to: '/hrms/training', label: 'Training', icon: <BoardsIcon /> });
  }
  // Anonymous pulse surveys and eNPS (AUT-190).
  if (allow(user, 'taskflow.hr.dashboard.read', 'taskflow.hr.policy.manage')) {
    nav.push({ to: '/hrms/surveys', label: 'Surveys', icon: <UsersIcon /> });
  }
  // Questions people sent to HR from Me (AUT-116).
  if (allow(user, 'taskflow.hr.employee.update')) {
    nav.push({ to: '/hrms/questions', label: 'Questions to HR', icon: <UsersIcon /> });
  }
  if (allow(user, 'taskflow.hr.discipline.read', 'taskflow.hr.discipline.manage', 'taskflow.hr.grievance.manage')) {
    nav.push({ to: '/hrms/cases', label: 'Warnings & grievances', icon: <BoardsIcon /> });
  }
  if (allow(user, 'taskflow.hr.attendance.read', 'taskflow.hr.attendance.manage')) {
    nav.push({ to: '/hrms/attendance', label: 'Attendance', icon: <TimesheetIcon /> });
  }
  if (allow(user, 'taskflow.hr.shift.manage', 'taskflow.hr.attendance.read', 'taskflow.hr.attendance.manage', 'taskflow.hr.leave.read', 'taskflow.hr.leave.manage')) {
    nav.push({ to: '/hrms/shifts', label: 'Shifts & roster', icon: <TimesheetIcon /> });
  }
  if (allow(user, 'taskflow.hr.leave.read', 'taskflow.hr.leave.manage')) {
    nav.push({ to: '/hrms/leave', label: 'Leave', icon: <IssuesIcon /> });
  }
  if (allow(user, 'taskflow.hr.payroll.read', 'taskflow.hr.payroll.manage', 'taskflow.hr.payroll.approve')) {
    nav.push({ to: '/hrms/payroll', label: 'Payroll', icon: <PackageIcon /> });
  }
  // Salary advances and employee loans (AUT-187).
  if (allow(user, 'taskflow.hr.payroll.read', 'taskflow.hr.payroll.manage', 'taskflow.hr.payroll.approve', 'taskflow.hr.salary.read', 'taskflow.hr.salary.manage')) {
    nav.push({ to: '/hrms/loans', label: 'Advances & loans', icon: <PackageIcon /> });
  }
  // Tax declarations and proofs (AUT-186).
  if (allow(user, 'taskflow.hr.payroll.read', 'taskflow.hr.payroll.manage', 'taskflow.hr.payroll.approve')) {
    nav.push({ to: '/hrms/tax', label: 'Tax planning', icon: <PackageIcon /> });
  }
  // Full and final settlements for leavers (AUT-182).
  if (allow(user, 'taskflow.hr.payroll.read', 'taskflow.hr.payroll.manage', 'taskflow.hr.payroll.approve')) {
    nav.push({ to: '/hrms/settlements', label: 'Final settlements', icon: <PackageIcon /> });
  }
  if (allow(user, 'taskflow.hr.onboarding.read', 'taskflow.hr.onboarding.manage')) {
    nav.push({ to: '/hrms/onboarding', label: 'On/offboarding', icon: <BoardsIcon /> });
  }
  // HR letters from templates (AUT-185).
  if (allow(user, 'taskflow.hr.document.read', 'taskflow.hr.document.manage')) {
    nav.push({ to: '/hrms/letters', label: 'Letters', icon: <UsersIcon /> });
  }
  // Changes to personal details and bank accounts asked for from Me (AUT-184).
  if (allow(user, 'taskflow.hr.employee.update', 'taskflow.hr.employee.read', 'taskflow.hr.salary.manage', 'taskflow.hr.payroll.manage')) {
    nav.push({ to: '/hrms/detail-changes', label: 'Detail changes', icon: <UsersIcon /> });
  }
  if (allow(user, 'taskflow.hr.employee.update', 'taskflow.hr.employee.read')) {
    nav.push({ to: '/hrms/resignations', label: 'Resignations', icon: <UsersIcon /> });
  }
  if (allow(user, 'taskflow.hr.hiring_request.create', 'taskflow.hr.hiring_request.approve', 'taskflow.hr.recruitment.read', 'taskflow.hr.recruitment.manage')) {
    nav.push({ to: '/hrms/hiring-requests', label: 'Hiring requests', icon: <PackageIcon /> });
  }
  if (allow(user, 'taskflow.hr.recruitment.read', 'taskflow.hr.recruitment.manage')) {
    nav.push({ to: '/hrms/recruitment', label: 'Recruitment', icon: <UsersIcon /> });
  }
  nav.push({ to: '/hrms/appraisals', label: 'Appraisals', icon: <IssuesIcon /> });
  if (allow(user, 'taskflow.hr.policy.manage', 'taskflow.hr.leave.read', 'taskflow.hr.leave.manage')) {
    nav.push({ to: '/hrms/leave-types', label: 'Leave types', icon: <SettingsIcon /> });
    nav.push({ to: '/hrms/holidays', label: 'Holidays', icon: <TimesheetIcon /> });
  }
  if (allow(user, 'taskflow.hr.policy.manage')) {
    nav.push({ to: '/hrms/settings', label: 'HR settings', icon: <AppHubSettingsIcon /> });
  }
  return nav;
}

/** Accounts — books & cost (finance system of record) */
export function buildAccountsNav(user: NavUser): NavItem[] {
  const nav: NavItem[] = [];
  if (
    !allow(
      user,
      'taskflow.accounts.dashboard.read',
      'taskflow.accounts.ledger.read',
      'taskflow.accounts.invoice.list',
      'taskflow.accounts.expense.list',
      'taskflow.accounts.expense.approve',
      'taskflow.accounts.report.read',
      'taskflow.cost_report.view',
      'taskflow.accounts.journal.read',
      'taskflow.accounts.bill.list',
      'taskflow.accounts.bill.approve',
      'taskflow.accounts.bank.read',
      'taskflow.accounts.chart.manage'
    )
  ) {
    return nav;
  }
  nav.push({ to: '/accounts', label: 'Dashboard', icon: <DashboardIcon />, end: true });
  if (allow(user, 'taskflow.accounts.ledger.read', 'taskflow.accounts.ledger.manage')) {
    nav.push({ to: '/accounts/ledger', label: 'Ledger', icon: <SettingsIcon /> });
  }
  if (allow(user, 'taskflow.accounts.invoice.list', 'taskflow.accounts.invoice.read')) {
    nav.push({ to: '/accounts/invoices', label: 'Invoices', icon: <PackageIcon /> });
  }
  if (allow(user, 'taskflow.accounts.expense.list', 'taskflow.accounts.expense.read', 'taskflow.accounts.expense.approve')) {
    nav.push({ to: '/accounts/expenses', label: 'Expenses', icon: <TimesheetIcon /> });
  }
  if (allow(user, 'taskflow.cost_report.view')) {
    nav.push({ to: '/cost-usage', label: 'Cost report', icon: <TimesheetIcon /> });
  }
  if (allow(user, 'taskflow.accounts.report.read', 'taskflow.cost_report.view')) {
    nav.push({ to: '/accounts/reports', label: 'Reports', icon: <SettingsIcon /> });
  }
  if (allow(user, 'taskflow.accounts.report.read', 'taskflow.accounts.tax_report.read', 'taskflow.accounts.journal.read')) {
    nav.push({ to: '/accounts/statements', label: 'Statements & tax', icon: <BoardsIcon /> });
  }
  if (allow(user, 'taskflow.accounts.journal.read', 'taskflow.accounts.journal.manage')) {
    nav.push({ to: '/accounts/journals', label: 'Journals', icon: <SettingsIcon /> });
    nav.push({ to: '/accounts/recurring-journals', label: 'Repeating journals', icon: <SettingsIcon /> });
  }
  if (allow(user, 'taskflow.accounts.chart.manage', 'taskflow.accounts.journal.read')) {
    nav.push({ to: '/accounts/opening-balances', label: 'Opening balances', icon: <SettingsIcon /> });
  }
  if (allow(user, 'taskflow.accounts.bill.list', 'taskflow.accounts.bill.manage', 'taskflow.accounts.bill.approve', 'taskflow.accounts.bill.pay')) {
    nav.push({ to: '/accounts/bills', label: 'Vendor bills', icon: <PackageIcon /> });
  }
  if (allow(user, 'taskflow.accounts.credit_note.manage', 'taskflow.accounts.invoice.list')) {
    nav.push({ to: '/accounts/credit-notes', label: 'Credit notes', icon: <PackageIcon /> });
  }
  if (allow(user, 'taskflow.accounts.bank.read', 'taskflow.accounts.bank.manage')) {
    nav.push({ to: '/accounts/banking', label: 'Banking', icon: <TimesheetIcon /> });
  }
  if (allow(user, 'taskflow.accounts.chart.manage', 'taskflow.accounts.journal.read')) {
    nav.push({ to: '/accounts/chart', label: 'Chart of accounts', icon: <BoardsIcon /> });
    nav.push({ to: '/accounts/books-settings', label: 'Books settings', icon: <AppHubSettingsIcon /> });
  }
  return nav;
}

/** Contracts — agreement lifecycle */
export function buildContractsNav(user: NavUser): NavItem[] {
  const nav: NavItem[] = [];
  if (
    !allow(
      user,
      'taskflow.contracts.dashboard.read',
      'taskflow.contracts.msa.list',
      'taskflow.contracts.retainer.list',
      'taskflow.contracts.renewal.read',
      'taskflow.contracts.sla.read',
      'taskflow.crm.contract.list'
    )
  ) {
    return nav;
  }
  nav.push({ to: '/contracts', label: 'Dashboard', icon: <DashboardIcon />, end: true });
  if (allow(user, 'taskflow.contracts.msa.list', 'taskflow.contracts.msa.read', 'taskflow.crm.contract.list')) {
    nav.push({ to: '/contracts/msas', label: 'MSAs', icon: <PackageIcon /> });
  }
  if (allow(user, 'taskflow.contracts.sla.read', 'taskflow.contracts.sla.manage', 'taskflow.crm.contract.list')) {
    nav.push({ to: '/contracts/slas', label: 'SLAs', icon: <SettingsIcon /> });
  }
  if (allow(user, 'taskflow.contracts.retainer.list', 'taskflow.crm.contract.list')) {
    nav.push({ to: '/contracts/retainers', label: 'Retainers & AMC', icon: <TimesheetIcon /> });
  }
  if (
    allow(
      user,
      'taskflow.contracts.msa.list',
      'taskflow.contracts.retainer.list',
      'taskflow.crm.contract.list'
    )
  ) {
    nav.push({ to: '/contracts/hourly', label: 'Hourly', icon: <TimesheetIcon /> });
  }
  if (allow(user, 'taskflow.contracts.renewal.read', 'taskflow.crm.contract.list')) {
    nav.push({ to: '/contracts/renewals', label: 'Renewals', icon: <IssuesIcon /> });
  }
  return nav;
}

/** Billing — commercial billing before posting to Accounts */
export function buildBillingNav(user: NavUser): NavItem[] {
  const nav: NavItem[] = [];
  if (
    !allow(
      user,
      'taskflow.billing.dashboard.read',
      'taskflow.billing.subscription.list',
      'taskflow.billing.invoice.list',
      'taskflow.billing.time_to_invoice.read',
      'taskflow.billing.tax.read',
      'taskflow.accounts.invoice.list'
    )
  ) {
    return nav;
  }
  nav.push({ to: '/billing', label: 'Dashboard', icon: <DashboardIcon />, end: true });
  if (allow(user, 'taskflow.billing.time_to_invoice.read', 'taskflow.billing.time_to_invoice.manage', 'taskflow.billing.dashboard.read')) {
    nav.push({ to: '/billing/time-to-invoice', label: 'Time to invoice', icon: <TimesheetIcon /> });
  }
  if (allow(user, 'taskflow.billing.subscription.list', 'taskflow.billing.subscription.manage', 'taskflow.billing.dashboard.read')) {
    nav.push({ to: '/billing/subscriptions', label: 'Subscriptions', icon: <PackageIcon /> });
  }
  if (allow(user, 'taskflow.billing.invoice.list', 'taskflow.billing.invoice.create', 'taskflow.billing.invoice.manage', 'taskflow.billing.dashboard.read')) {
    nav.push({ to: '/billing/invoices', label: 'Invoices', icon: <SettingsIcon /> });
  }
  if (allow(user, 'taskflow.billing.tax.read', 'taskflow.billing.tax.manage', 'taskflow.billing.dashboard.read')) {
    nav.push({ to: '/billing/tax', label: 'Tax & GST', icon: <IssuesIcon /> });
  }
  return nav;
}

/** Core — company profile, currencies, ROE, modules */
export function buildCoreNav(user: NavUser): NavItem[] {
  const nav: NavItem[] = [];
  if (
    !allow(
      user,
      'taskflow.core.company.read',
      'taskflow.core.company.update',
      'taskflow.core.currency.read',
      'taskflow.core.currency.manage',
      'taskflow.core.exchange_rate.read',
      'taskflow.core.exchange_rate.manage',
      'taskflow.core.modules.manage',
      'taskflow.platform.settings.manage',
      'taskflow.platform.announcement.manage',
      'taskflow.platform.profitability.read',
      'taskflow.automation.read',
      'taskflow.automation.manage',
      'taskflow.ai.manage'
    )
  ) {
    return nav;
  }
  if (allow(user, 'taskflow.core.company.read', 'taskflow.core.company.update')) {
    nav.push({ to: '/core/company', label: 'Company', icon: <SettingsIcon />, end: true });
  }
  // Every member may see who else is in the workspace; admins change it (AUT-346).
  nav.push({ to: '/core/members', label: 'Members', icon: <SettingsIcon /> });
  if (allow(user, 'taskflow.core.company.read', 'taskflow.core.company.update', 'taskflow.platform.settings.manage')) {
    nav.push({ to: '/core/reminders', label: 'Reminders', icon: <TimesheetIcon /> });
  }
  // Pick lists of every module (AUT-246), for Core admins and the admins of the modules that own them.
  if (
    allow(
      user,
      'taskflow.core.company.read',
      'taskflow.core.company.update',
      'taskflow.assets.inventory.manage',
      'taskflow.procurement.settings.manage',
      'taskflow.hr.policy.manage',
      'taskflow.calendar.meeting.manage',
      'taskflow.documents.template.manage',
      'taskflow.contracts.msa.manage',
      'taskflow.customer_portal.org.manage',
      'taskflow.crm.settings.manage'
    )
  ) {
    nav.push({ to: '/core/lists', label: 'Lists', icon: <SettingsIcon /> });
  }
  if (allow(user, 'taskflow.core.currency.read', 'taskflow.core.currency.manage')) {
    nav.push({ to: '/core/currencies', label: 'Currencies', icon: <PackageIcon /> });
  }
  // Countries, currencies and regions from public data sets (AUT-256).
  if (allow(user, 'taskflow.core.currency.read', 'taskflow.core.currency.manage', 'taskflow.core.company.read', 'taskflow.core.company.update', 'taskflow.platform.settings.manage')) {
    nav.push({ to: '/core/standard-lists', label: 'Standard lists', icon: <PackageIcon /> });
  }
  if (allow(user, 'taskflow.core.exchange_rate.read', 'taskflow.core.exchange_rate.manage')) {
    nav.push({ to: '/core/exchange-rates', label: 'Exchange rates', icon: <TimesheetIcon /> });
  }
  if (allow(user, 'taskflow.core.modules.manage')) {
    nav.push({ to: '/core/modules', label: 'Modules', icon: <BoardsIcon /> });
  }
  if (allow(user, 'taskflow.platform.settings.manage')) {
    nav.push({ to: '/core/preferences', label: 'Preferences', icon: <AppHubSettingsIcon /> });
    nav.push({ to: '/core/security', label: 'Security', icon: <ShieldIcon /> });
  }
  if (allow(user, 'taskflow.ai.manage')) {
    nav.push({ to: '/core/ai', label: 'AI', icon: <DashboardIcon /> });
    nav.push({ to: '/core/ask', label: `Ask ${APP_NAME}`, icon: <InboxIcon /> });
  }
  if (allow(user, 'taskflow.automation.read', 'taskflow.automation.manage')) {
    nav.push({ to: '/core/automations', label: 'Automations', icon: <BoardsIcon /> });
  }
  if (allow(user, 'taskflow.platform.announcement.manage')) {
    nav.push({ to: '/core/announcements', label: 'Announcements', icon: <InboxIcon /> });
  }
  if (allow(user, 'taskflow.platform.profitability.read')) {
    nav.push({ to: '/core/insights', label: 'Management insights', icon: <DashboardIcon /> });
  }
  return nav;
}

/** Assets / CMDB */
export function buildAssetsNav(user: NavUser): NavItem[] {
  const nav: NavItem[] = [];
  if (
    !allow(
      user,
      'taskflow.assets.dashboard.read',
      'taskflow.assets.inventory.list',
      'taskflow.assets.license.list',
      'taskflow.assets.server.list',
      'taskflow.assets.warranty.read'
    )
  ) {
    return nav;
  }
  nav.push({ to: '/assets', label: 'Dashboard', icon: <DashboardIcon />, end: true });
  nav.push({ to: '/assets/inventory', label: 'Inventory', icon: <PackageIcon /> });
  nav.push({ to: '/assets/servers', label: 'Servers', icon: <IssuesIcon /> });
  if (allow(user, 'taskflow.assets.server.list', 'taskflow.assets.server.manage')) {
    nav.push({ to: '/assets/cmdb', label: 'Config items', icon: <IssuesIcon /> });
    nav.push({ to: '/assets/changes', label: 'Changes', icon: <TimesheetIcon /> });
  }
  nav.push({ to: '/assets/licenses', label: 'Licenses', icon: <SettingsIcon /> });
  if (allow(user, 'taskflow.assets.inventory.list', 'taskflow.assets.inventory.manage')) nav.push({ to: '/assets/discovery', label: 'Discovery', icon: <PackageIcon /> });
  if (allow(user, 'taskflow.assets.inventory.list', 'taskflow.assets.inventory.manage')) nav.push({ to: '/assets/lifecycle', label: 'Lifecycle', icon: <PackageIcon /> });
  if (allow(user, 'taskflow.accounts.report.read', 'taskflow.accounts.journal.read', 'taskflow.accounts.chart.manage', 'taskflow.assets.inventory.list', 'taskflow.assets.inventory.manage')) nav.push({ to: '/assets/depreciation', label: 'Depreciation', icon: <PackageIcon /> });
  if (allow(user, 'taskflow.assets.license.list', 'taskflow.assets.license.manage')) nav.push({ to: '/assets/licence-management', label: 'Licence management', icon: <PackageIcon /> });
  nav.push({ to: '/assets/warranty', label: 'Warranty', icon: <TimesheetIcon /> });
  return nav;
}

/** Resources — plan staffing then measure */
export function buildResourcesNav(user: NavUser): NavItem[] {
  const nav: NavItem[] = [];
  if (
    !allow(
      user,
      'taskflow.resources.dashboard.read',
      'taskflow.resources.utilization.read',
      'taskflow.resources.bench.read',
      'taskflow.resources.engagement.read',
      'taskflow.resources.allocation.read',
      'taskflow.resources.forecast.read',
      'taskflow.analytics.view'
    )
  ) {
    return nav;
  }
  if (
    allow(
      user,
      'taskflow.resources.dashboard.read',
      'taskflow.resources.utilization.read',
      'taskflow.resources.bench.read',
      'taskflow.resources.allocation.read',
      'taskflow.resources.forecast.read',
      'taskflow.analytics.view'
    )
  ) {
    nav.push({ to: '/resources', label: 'Dashboard', icon: <DashboardIcon />, end: true });
  }
  if (allow(user, 'taskflow.resources.allocation.read', 'taskflow.resources.allocation.manage')) {
    nav.push({ to: '/resources/allocations', label: 'Allocations', icon: <ProjectsIcon /> });
  }
  if (allow(user, 'taskflow.resources.allocation.read', 'taskflow.resources.utilization.read')) {
    nav.push({ to: '/resources/schedule', label: 'Schedule', icon: <GanttIcon /> });
  }
  if (allow(user, 'taskflow.resources.utilization.read')) {
    nav.push({ to: '/resources/utilization', label: 'Utilization', icon: <TimesheetIcon /> });
  }
  if (allow(user, 'taskflow.resources.engagement.read', 'taskflow.resources.utilization.read')) {
    nav.push({ to: '/resources/engagement', label: 'Engagement', icon: <BoardsIcon /> });
  }
  if (allow(user, 'taskflow.resources.bench.read')) {
    nav.push({ to: '/resources/bench', label: 'Bench', icon: <UsersIcon /> });
  }
  if (allow(user, 'taskflow.resources.forecast.read', 'taskflow.resources.forecast.manage')) {
    nav.push({ to: '/resources/forecast', label: 'Forecast', icon: <SettingsIcon /> });
  }
  if (allow(user, 'taskflow.resources.allocation.read')) {
    nav.push({ to: '/resources/conflicts', label: 'Conflicts', icon: <IssuesIcon /> });
  }
  if (
    allow(
      user,
      'taskflow.resources.allocation.read',
      'taskflow.resources.allocation.manage',
      'taskflow.resources.bench.read',
      'taskflow.resources.utilization.read',
      'taskflow.resources.profile.manage',
      'taskflow.resources.settings.manage'
    )
  ) {
    nav.push({ to: '/resources/team', label: 'Team', icon: <UsersIcon /> });
  }
  if (
    allow(
      user,
      'taskflow.resources.team.manage',
      'taskflow.resources.engagement.read',
      'taskflow.resources.allocation.read',
      'taskflow.resources.utilization.read'
    )
  ) {
    nav.push({ to: '/resources/teams', label: 'Teams', icon: <UsersIcon /> });
  }
  return nav;
}

/** Procurement */
export function buildProcurementNav(user: NavUser): NavItem[] {
  const nav: NavItem[] = [];
  if (
    !allow(
      user,
      'taskflow.procurement.dashboard.read',
      'taskflow.procurement.vendor.list',
      'taskflow.procurement.po.list',
      'taskflow.procurement.po.create',
      'taskflow.procurement.po.approve',
      'taskflow.procurement.license.list',
      'taskflow.procurement.settings.manage'
    )
  ) {
    return nav;
  }
  nav.push({ to: '/procurement', label: 'Dashboard', icon: <DashboardIcon />, end: true });
  nav.push({ to: '/procurement/vendors', label: 'Vendors', icon: <UsersIcon /> });
  nav.push({ to: '/procurement/requests', label: 'Requests', icon: <PackageIcon /> });
  nav.push({ to: '/procurement/pos', label: 'Purchase orders', icon: <PackageIcon /> });
  nav.push({ to: '/procurement/licenses', label: 'License buys', icon: <SettingsIcon /> });
  return nav;
}

/** Documents — templates then commercial then policies */
export function buildDocumentsNav(user: NavUser): NavItem[] {
  const nav: NavItem[] = [];
  if (
    !allow(
      user,
      'taskflow.documents.dashboard.read',
      'taskflow.documents.proposal.list',
      'taskflow.documents.sow.list',
      'taskflow.documents.policy.list',
      'taskflow.documents.template.list'
    )
  ) {
    return nav;
  }
  nav.push({ to: '/documents', label: 'Dashboard', icon: <DashboardIcon />, end: true });
  nav.push({ to: '/documents/templates', label: 'Templates', icon: <RolesIcon /> });
  nav.push({ to: '/documents/proposals', label: 'Proposals', icon: <PackageIcon /> });
  nav.push({ to: '/documents/sows', label: 'SOWs', icon: <IssuesIcon /> });
  nav.push({ to: '/documents/policies', label: 'Policies', icon: <SettingsIcon /> });
  nav.push({ to: '/documents/other', label: 'Other documents', icon: <PackageIcon /> });
  return nav;
}

/** Monitor — project list, then project-scoped telemetry */
export function buildMonitorNav(user: NavUser, pathname = ''): NavItem[] {
  const nav: NavItem[] = [];
  if (!allow(user, 'taskflow.monitor.project.read', 'taskflow.monitor.log.read', 'taskflow.monitor.error.read')) {
    return nav;
  }
  nav.push({ to: '/monitor', label: 'Projects', icon: <ProjectsIcon />, end: true });
  if (allow(user, 'taskflow.monitor.status_page.manage')) {
    nav.push({ to: '/monitor/status-pages', label: 'Status pages', icon: <BoardsIcon /> });
  }
  if (allow(user, 'taskflow.monitor.postmortem.read', 'taskflow.monitor.postmortem.manage')) {
    nav.push({ to: '/monitor/postmortems', label: 'Postmortems', icon: <IssuesIcon /> });
  }
  if (allow(user, 'taskflow.monitor.uptime.read', 'taskflow.monitor.project.read')) {
    nav.push({ to: '/monitor/uptime-reports', label: 'Client uptime reports', icon: <TimesheetIcon /> });
  }
  const match = pathname.match(/^\/monitor\/([^/]+)/);
  const pid = match?.[1] && !['status-pages', 'postmortems', 'uptime-reports'].includes(match[1]) ? match[1] : undefined;
  if (!pid) return nav;
  const base = `/monitor/${pid}`;
  nav.push({ to: base, label: 'Overview', icon: <DashboardIcon />, end: true });
  nav.push({ to: `${base}/setup`, label: 'Setup', icon: <SettingsIcon /> });
  nav.push({ to: `${base}/alerts`, label: 'Alerts', icon: <InboxIcon /> });
  nav.push({ to: `${base}/logs`, label: 'Logs', icon: <InboxIcon /> });
  nav.push({ to: `${base}/errors`, label: 'Errors', icon: <IssuesIcon /> });
  nav.push({ to: `${base}/live`, label: 'Live users', icon: <UsersIcon /> });
  nav.push({ to: `${base}/performance`, label: 'Performance', icon: <TimesheetIcon /> });
  nav.push({ to: `${base}/http`, label: 'HTTP', icon: <BoardsIcon /> });
  nav.push({ to: `${base}/vitals`, label: 'Page performance', icon: <BoardsIcon /> });
  nav.push({ to: `${base}/uptime`, label: 'Uptime', icon: <TimesheetIcon /> });
  nav.push({ to: `${base}/slos`, label: 'SLOs', icon: <DashboardIcon /> });
  nav.push({ to: `${base}/maintenance`, label: 'Maintenance', icon: <SettingsIcon /> });
  nav.push({ to: `${base}/security`, label: 'Security', icon: <IssuesIcon /> });
  nav.push({ to: `${base}/servers`, label: 'Servers', icon: <BoardsIcon /> });
  nav.push({ to: `${base}/releases`, label: 'Releases', icon: <PackageIcon /> });
  nav.push({ to: `${base}/deploys`, label: 'Deploys', icon: <PackageIcon /> });
  nav.push({ to: `${base}/events`, label: 'Events', icon: <InboxIcon /> });
  nav.push({ to: `${base}/devices`, label: 'Devices', icon: <UsersIcon /> });
  nav.push({ to: `${base}/mobile`, label: 'Mobile crashes', icon: <IssuesIcon /> });
  return nav;
}

/** Calendar — recurring team vs customer-facing */
export function buildCalendarNav(user: NavUser): NavItem[] {
  const nav: NavItem[] = [];
  if (
    !allow(
      user,
      'taskflow.calendar.dashboard.read',
      'taskflow.calendar.meeting.list',
      'taskflow.calendar.demo.list',
      'taskflow.calendar.review.list'
    )
  ) {
    return nav;
  }
  nav.push({ to: '/calendar', label: 'Dashboard', icon: <DashboardIcon />, end: true });
  nav.push({ to: '/calendar/meetings', label: 'Meetings', icon: <InboxIcon /> });
  nav.push({ to: '/calendar/standups', label: 'Standups', icon: <TimesheetIcon /> });
  nav.push({ to: '/calendar/demos', label: 'Demos', icon: <ProjectsIcon /> });
  nav.push({ to: '/calendar/reviews', label: 'Reviews', icon: <IssuesIcon /> });
  nav.push({ to: '/calendar/other', label: 'Other events', icon: <InboxIcon /> });
  return nav;
}

/** @deprecated use module-specific builders */
export function buildGlobalNav(user: NavUser): NavItem[] {
  return buildPmNav(user);
}
