import { Suspense, useEffect } from 'react';
import { lazyNamed, lazyPage } from './lib/lazyPage';
import PageSuspense from './components/PageSuspense';
import { BrowserRouter, Routes, Route, Navigate, useSearchParams } from 'react-router-dom';
import { AuthProvider } from './contexts/AuthContext';
import { useAuth } from './contexts/useAuth';
import { PlatformModulesProvider } from './contexts/PlatformModulesContext';
import { BookmarksProvider } from './contexts/BookmarksContext';
import { usePushRegistration } from './hooks/usePushRegistration';
import { MonitorInstrumentation } from './components/MonitorInstrumentation';
import { AppDisplayTitle } from './hooks/useAppDisplayName';
import { NotificationsProvider } from './contexts/NotificationsContext';
import { TaskflowAuthGuard } from './components/ProtectedRoute';
import HomeLayout from './components/layouts/HomeLayout';
import {
  PmModuleLayout,
  AuthModuleLayout,
  CrmModuleLayout,
  ServiceModuleLayout,
  PortalAdminModuleLayout,
  InboxModuleLayout,
  MyWorkspaceModuleLayout,
  HrmsModuleLayout,
  AccountsModuleLayout,
  ContractsModuleLayout,
  BillingModuleLayout,
  AssetsModuleLayout,
  ResourcesModuleLayout,
  ProcurementModuleLayout,
  DocumentsModuleLayout,
  CalendarModuleLayout,
  MonitorModuleLayout,
  CoreModuleLayout,
} from './components/layouts/ModuleLayouts';
import PortalRoute from './components/PortalRoute';
import GuestRoute from './components/GuestRoute';
import ProjectLayout from './components/ProjectLayout';
// Customer Portal pages
// Admin customer pages

import { I18nProvider } from './i18n/I18nProvider';
import { UploadProgressTray } from './components/attachment/UploadProgress';

// Every screen loads on demand, in its own chunk (AUT-418). Layouts, guards and providers stay in the main bundle.
const Home = lazyPage(() => import('./pages/Home'));
// What's new loads after sign-in, not in the first download.
const WhatsNewChecker = lazyNamed(() => import('./components/WhatsNewModal'), 'WhatsNewChecker');
const Inbox = lazyPage(() => import('./pages/Inbox'));
const Login = lazyPage(() => import('./pages/Login'));
const Register = lazyPage(() => import('./pages/Register'));
const OAuthCallback = lazyPage(() => import('./pages/auth/OAuthCallback'));
const OAuthError = lazyPage(() => import('./pages/auth/OAuthError'));
const LinkSignIn = lazyNamed(() => import('./pages/auth/LinkSignIn'), 'LinkSignIn');
const LinkSignInConfirm = lazyNamed(() => import('./pages/auth/LinkSignIn'), 'LinkSignInConfirm');
const IdeLogin = lazyPage(() => import('./pages/auth/IdeLogin'));
const DeviceAuthorize = lazyPage(() => import('./pages/auth/DeviceAuthorize'));
const McpAuthorize = lazyPage(() => import('./pages/auth/McpAuthorize'));
const McpDocs = lazyPage(() => import('./pages/McpDocs'));
const ForgotPassword = lazyPage(() => import('./pages/ForgotPassword'));
const ResetPassword = lazyPage(() => import('./pages/ResetPassword'));
const NotMe = lazyPage(() => import('./pages/NotMe'));
const Dashboard = lazyPage(() => import('./pages/Dashboard'));
const Projects = lazyPage(() => import('./pages/Projects'));
const ProjectTemplates = lazyPage(() => import('./pages/ProjectTemplates'));
const DesignationTemplates = lazyPage(() => import('./pages/DesignationTemplates'));
const Profile = lazyPage(() => import('./pages/Profile'));
const NotificationPreferences = lazyPage(() => import('./pages/NotificationPreferences'));
const SelfService = lazyPage(() => import('./pages/me/SelfService'));
const ProjectGovernance = lazyPage(() => import('./pages/ProjectGovernance'));
const PortalStatusReports = lazyNamed(() => import('./pages/ProjectGovernance'), 'PortalStatusReports');
const PublicRate = lazyNamed(() => import('./pages/PublicPages'), 'PublicRate');
const PublicStatus = lazyNamed(() => import('./pages/PublicPages'), 'PublicStatus');
const HrSettingsPage = lazyNamed(() => import('./pages/hrms/HrPeople'), 'HrSettingsPage');
const HrLeaveTypesPage = lazyNamed(() => import('./pages/hrms/HrPeople'), 'HrLeaveTypesPage');
const HrHolidaysPage = lazyNamed(() => import('./pages/hrms/HrPeople'), 'HrHolidaysPage');
const HrOnboardingPage = lazyNamed(() => import('./pages/hrms/HrPeople'), 'HrOnboardingPage');
const HrRecruitmentPage = lazyNamed(() => import('./pages/hrms/HrPeople'), 'HrRecruitmentPage');
const HrAppraisalsPage = lazyNamed(() => import('./pages/hrms/HrPeople'), 'HrAppraisalsPage');
const BooksSettings = lazyNamed(() => import('./pages/accounts/Books'), 'BooksSettings');
const ChartOfAccounts = lazyNamed(() => import('./pages/accounts/Books'), 'ChartOfAccounts');
const Journals = lazyNamed(() => import('./pages/accounts/Books'), 'Journals');
const FinancialReports = lazyNamed(() => import('./pages/accounts/Books'), 'FinancialReports');
const VendorBills = lazyNamed(() => import('./pages/accounts/Books'), 'VendorBills');
const CreditNotes = lazyNamed(() => import('./pages/accounts/Books'), 'CreditNotes');
const Banking = lazyNamed(() => import('./pages/accounts/Books'), 'Banking');
const OpeningBalances = lazyNamed(() => import('./pages/accounts/BooksSetup'), 'OpeningBalances');
const RecurringJournals = lazyNamed(() => import('./pages/accounts/BooksSetup'), 'RecurringJournals');
const CorePreferences = lazyNamed(() => import('./pages/core/CoreAdmin'), 'CorePreferences');
const CoreSecurity = lazyNamed(() => import('./pages/core/CoreAdmin'), 'CoreSecurity');
const AnnouncementsAdmin = lazyNamed(() => import('./pages/core/CoreAdmin'), 'AnnouncementsAdmin');
const ManagementInsights = lazyNamed(() => import('./pages/core/CoreAdmin'), 'ManagementInsights');
const ServiceSettingsPage = lazyNamed(() => import('./pages/service/ServiceSettings'), 'ServiceSettingsPage');
const SavedRepliesPage = lazyNamed(() => import('./pages/service/ServiceSettings'), 'SavedRepliesPage');
const CrmCommissions = lazyNamed(() => import('./pages/crm/CrmSalesTools'), 'CrmCommissions');
const MailboxSettings = lazyNamed(() => import('./pages/crm/CrmSalesTools'), 'MailboxSettings');
const MonitorStatusPages = lazyNamed(() => import('./pages/monitor/MonitorStatusAndPostmortems'), 'MonitorStatusPages');
const MonitorPostmortems = lazyNamed(() => import('./pages/monitor/MonitorStatusAndPostmortems'), 'MonitorPostmortems');
const Issues = lazyPage(() => import('./pages/Issues'));
const GlobalIssues = lazyPage(() => import('./pages/GlobalIssues'));
const Workload = lazyPage(() => import('./pages/Workload'));
const Estimates = lazyPage(() => import('./pages/Estimates'));
const Portfolio = lazyPage(() => import('./pages/Portfolio'));
const ExecutiveDashboard = lazyPage(() => import('./pages/ExecutiveDashboard'));
const ControlGuard = lazyNamed(() => import('./pages/guard/ControlGuard'), 'ControlGuard');
const RiskRadar = lazyNamed(() => import('./pages/radar/RiskRadar'), 'RiskRadar');
const Analytics = lazyPage(() => import('./pages/Analytics'));
const TestCases = lazyPage(() => import('./pages/TestCases'));
const TestPlans = lazyPage(() => import('./pages/TestPlans'));
const TestCycleRun = lazyPage(() => import('./pages/TestCycleRun'));
const DefectMetrics = lazyPage(() => import('./pages/DefectMetrics'));
const CostUsage = lazyPage(() => import('./pages/CostUsage'));
const PerformanceReport = lazyPage(() => import('./pages/PerformanceReport'));
const Reports = lazyPage(() => import('./pages/Reports'));
const Traceability = lazyPage(() => import('./pages/Traceability'));
const AuditLogs = lazyPage(() => import('./pages/AuditLogs'));
const IssueDetail = lazyPage(() => import('./pages/IssueDetail'));
const Boards = lazyPage(() => import('./pages/Boards'));
const Backlog = lazyPage(() => import('./pages/Backlog'));
const Sprints = lazyPage(() => import('./pages/Sprints'));
const SprintReport = lazyPage(() => import('./pages/SprintReport'));
const FlowReports = lazyPage(() => import('./pages/FlowReports'));
const IssueTemplatesRecurring = lazyPage(() => import('./pages/IssueTemplatesRecurring'));
const Gantt = lazyPage(() => import('./pages/Gantt'));
const Roadmap = lazyPage(() => import('./pages/Roadmap'));
const ProjectDashboard = lazyPage(() => import('./pages/ProjectDashboard'));
const ProjectSettings = lazyPage(() => import('./pages/ProjectSettings'));
const EstimateApprovals = lazyPage(() => import('./pages/EstimateApprovals'));
const Approvals = lazyPage(() => import('./pages/approvals/Approvals'));
const ProjectImport = lazyPage(() => import('./pages/ProjectImport'));
const ProjectAdoSync = lazyPage(() => import('./pages/ProjectAdoSync'));
const IssueLinkGraph = lazyPage(() => import('./pages/IssueLinkGraph'));
const Versions = lazyPage(() => import('./pages/Versions'));
const IssueTrash = lazyPage(() => import('./pages/IssueTrash'));
const Timesheet = lazyPage(() => import('./pages/Timesheet'));
const Roles = lazyPage(() => import('./pages/Roles'));
const RolePermissions = lazyPage(() => import('./pages/RolePermissions'));
const AccessRules = lazyPage(() => import('./pages/AccessRules'));
const PermissionExceptions = lazyPage(() => import('./pages/PermissionExceptions'));
const UserPermissions = lazyPage(() => import('./pages/UserPermissions'));
const Users = lazyPage(() => import('./pages/Users'));
const PortalDashboard = lazyPage(() => import('./pages/portal/PortalDashboard'));
const RequestList = lazyPage(() => import('./pages/portal/RequestList'));
const NewRequest = lazyPage(() => import('./pages/portal/NewRequest'));
const RequestDetail = lazyPage(() => import('./pages/portal/RequestDetail'));
const PortalTeam = lazyPage(() => import('./pages/portal/PortalTeam'));
const PortalRoles = lazyPage(() => import('./pages/portal/PortalRoles'));
const PortalProjects = lazyPage(() => import('./pages/portal/PortalProjects'));
const PortalTickets = lazyPage(() => import('./pages/portal/PortalTickets'));
const PortalTicketDetail = lazyPage(() => import('./pages/portal/PortalTicketDetail'));
const PortalApprovalQueue = lazyPage(() => import('./pages/portal/PortalApprovalQueue'));
const PortalProfile = lazyPage(() => import('./pages/portal/PortalProfile'));
const CustomerOrgs = lazyPage(() => import('./pages/admin/CustomerOrgs'));
const CustomerOrgDetail = lazyPage(() => import('./pages/admin/CustomerOrgDetail'));
const Customer360 = lazyPage(() => import('./pages/customers/Customer360'));
const Employee360 = lazyPage(() => import('./pages/employees/Employee360'));
const CustomerRequestApprovals = lazyPage(() => import('./pages/admin/CustomerRequestApprovals'));
const StandaloneAppSettings = lazyPage(() => import('./pages/StandaloneAppSettings'));
const NoWorkspace = lazyPage(() => import('./pages/NoWorkspace'));
const JoinWorkspace = lazyPage(() => import('./pages/JoinWorkspace'));
const WorkspaceMembers = lazyPage(() => import('./pages/core/WorkspaceMembers'));
const KnowledgeBase = lazyPage(() => import('./pages/service/KnowledgeBase'));
const CrmDashboard = lazyPage(() => import('./pages/crm/CrmDashboard'));
const CrmDealDetail = lazyPage(() => import('./pages/crm/CrmDealDetail'));
const CrmAccounts = lazyPage(() => import('./pages/crm/CrmAccounts'));
const CrmAccountDetail = lazyPage(() => import('./pages/crm/CrmAccountDetail'));
const CrmContacts = lazyPage(() => import('./pages/crm/CrmContacts'));
const CrmDeals = lazyPage(() => import('./pages/crm/CrmDeals'));
const CrmLeads = lazyPage(() => import('./pages/crm/CrmLeads'));
const CrmLeadForm = lazyPage(() => import('./pages/crm/CrmLeadForm'));
const CrmLeadDetail = lazyPage(() => import('./pages/crm/CrmLeadDetail'));
const CrmQuotes = lazyPage(() => import('./pages/crm/CrmQuotes'));
const CrmQuoteDetail = lazyPage(() => import('./pages/crm/CrmQuoteDetail'));
const CrmQuoteForm = lazyPage(() => import('./pages/crm/CrmQuoteForm'));
const CrmActivities = lazyPage(() => import('./pages/crm/CrmActivities'));
const CrmCampaigns = lazyPage(() => import('./pages/crm/CrmCampaigns'));
const CrmCampaignDetail = lazyPage(() => import('./pages/crm/CrmCampaignDetail'));
const CrmFollowUps = lazyPage(() => import('./pages/crm/CrmFollowUps'));
const CrmContracts = lazyPage(() => import('./pages/crm/CrmContracts'));
const CrmSettings = lazyPage(() => import('./pages/crm/CrmSettings'));
const ServiceDesk = lazyPage(() => import('./pages/service/ServiceDesk'));
const ServiceDashboard = lazyPage(() => import('./pages/service/ServiceDashboard'));
const ServiceSla = lazyPage(() => import('./pages/service/ServiceSla'));
const HrmsDashboard = lazyPage(() => import('./pages/hrms/HrmsDashboard'));
const HrmsJobChanges = lazyNamed(() => import('./pages/hrms/JobChange'), 'HrmsJobChanges');
const HiringRequestsPage = lazyNamed(() => import('./pages/hrms/HiringRequests'), 'HiringRequestsPage');
const HandoversPage = lazyNamed(() => import('./pages/crm/HandoverPanel'), 'HandoversPage');
const HandoverDetailPage = lazyNamed(() => import('./pages/crm/HandoverPanel'), 'HandoverDetailPage');
const HrmsEmployees = lazyNamed(() => import('./pages/hrms/HrmsSections'), 'HrmsEmployees');
const HrmsAttendance = lazyNamed(() => import('./pages/hrms/HrmsSections'), 'HrmsAttendance');
const HrmsLeave = lazyNamed(() => import('./pages/hrms/HrmsSections'), 'HrmsLeave');
const HrmsPayroll = lazyNamed(() => import('./pages/hrms/HrmsSections'), 'HrmsPayroll');
const HrmsShifts = lazyNamed(() => import('./pages/hrms/ShiftsRoster'), 'HrmsShifts');
const HrmsProbation = lazyNamed(() => import('./pages/hrms/Probation'), 'HrmsProbation');
const HrmsDocuments = lazyNamed(() => import('./pages/hrms/EmployeeDocuments'), 'HrmsDocuments');
const HrmsTraining = lazyNamed(() => import('./pages/hrms/Training'), 'HrmsTraining');
const HrmsQuestions = lazyNamed(() => import('./pages/hrms/HrQuestions'), 'HrmsQuestions');
const HrmsCases = lazyNamed(() => import('./pages/hrms/Cases'), 'HrmsCases');
const HrmsResignations = lazyNamed(() => import('./pages/hrms/Resignations'), 'HrmsResignations');
const HrmsOrgPlanning = lazyNamed(() => import('./pages/hrms/OrgPlanning'), 'HrmsOrgPlanning');
const HrmsSurveys = lazyNamed(() => import('./pages/hrms/Surveys'), 'HrmsSurveys');
const HrmsLoans = lazyNamed(() => import('./pages/hrms/Loans'), 'HrmsLoans');
const HrDetailChanges = lazyNamed(() => import('./pages/hrms/MyDetails'), 'HrDetailChanges');
const HrLetters = lazyNamed(() => import('./pages/hrms/Letters'), 'HrLetters');
const PublicLetterCheck = lazyNamed(() => import('./pages/hrms/Letters'), 'PublicLetterCheck');
const HrTaxPlanning = lazyNamed(() => import('./pages/hrms/TaxPlanning'), 'HrTaxPlanning');
const HrmsSettlements = lazyNamed(() => import('./pages/hrms/Settlements'), 'HrmsSettlements');
const AccountsDashboard = lazyPage(() => import('./pages/accounts/AccountsDashboard'));
const AccountsLedger = lazyNamed(() => import('./pages/accounts/AccountsSections'), 'AccountsLedger');
const AccountsInvoices = lazyNamed(() => import('./pages/accounts/AccountsSections'), 'AccountsInvoices');
const AccountsExpenses = lazyNamed(() => import('./pages/accounts/AccountsSections'), 'AccountsExpenses');
const AccountsReports = lazyNamed(() => import('./pages/accounts/AccountsSections'), 'AccountsReports');
const ContractsDashboard = lazyPage(() => import('./pages/contracts/ContractsDashboard'));
const ContractsMsas = lazyNamed(() => import('./pages/contracts/ContractsSections'), 'ContractsMsas');
const ContractsRetainers = lazyNamed(() => import('./pages/contracts/ContractsSections'), 'ContractsRetainers');
const ContractsHourly = lazyNamed(() => import('./pages/contracts/ContractsSections'), 'ContractsHourly');
const ContractsRenewals = lazyNamed(() => import('./pages/contracts/ContractsSections'), 'ContractsRenewals');
const ContractsSlas = lazyNamed(() => import('./pages/contracts/ContractsSections'), 'ContractsSlas');
const ContractsAgreementDetail = lazyNamed(() => import('./pages/contracts/ContractsSections'), 'ContractsAgreementDetail');
const BillingDashboard = lazyPage(() => import('./pages/billing/BillingDashboard'));
const BillingSubscriptions = lazyNamed(() => import('./pages/billing/BillingSections'), 'BillingSubscriptions');
const BillingTimeToInvoice = lazyNamed(() => import('./pages/billing/BillingSections'), 'BillingTimeToInvoice');
const BillingInvoices = lazyNamed(() => import('./pages/billing/BillingSections'), 'BillingInvoices');
const BillingTax = lazyNamed(() => import('./pages/billing/BillingSections'), 'BillingTax');
const BillingInvoiceForm = lazyPage(() => import('./pages/billing/BillingInvoiceForm'));
const BillingInvoiceDetail = lazyPage(() => import('./pages/billing/BillingInvoiceDetail'));
const CoreAi = lazyNamed(() => import('./pages/core/CoreAi'), 'CoreAi');
const CoreAsk = lazyNamed(() => import('./pages/core/CoreAsk'), 'CoreAsk');
const CoreAutomations = lazyNamed(() => import('./pages/core/CoreAutomations'), 'CoreAutomations');
const AutomationEditor = lazyNamed(() => import('./pages/core/AutomationEditor'), 'AutomationEditor');
const AskPage = lazyPage(() => import('./pages/Ask'));
const MeetingNotesPage = lazyPage(() => import('./pages/MeetingNotes'));
const CoreCompany = lazyPage(() => import('./pages/core/CoreCompany'));
const CoreCurrencies = lazyPage(() => import('./pages/core/CoreCurrencies'));
const CoreExchangeRates = lazyPage(() => import('./pages/core/CoreExchangeRates'));
const CoreReminders = lazyPage(() => import('./pages/core/CoreReminders'));
const CoreLists = lazyPage(() => import('./pages/core/CoreLists'));
const CoreStandardLists = lazyPage(() => import('./pages/core/CoreStandardLists'));
const CoreDataSources = lazyPage(() => import('./pages/core/CoreDataSources'));
const CoreModules = lazyPage(() => import('./pages/core/CoreModules'));
const AssetsDashboard = lazyPage(() => import('./pages/assets/AssetsDashboard'));
const Cmdb = lazyPage(() => import('./pages/assets/Cmdb'));
const Changes = lazyPage(() => import('./pages/assets/Changes'));
const Discovery = lazyPage(() => import('./pages/assets/Discovery'));
const Lifecycle = lazyPage(() => import('./pages/assets/Lifecycle'));
const AssetByTag = lazyNamed(() => import('./pages/assets/Lifecycle'), 'AssetByTag');
const Depreciation = lazyPage(() => import('./pages/assets/Depreciation'));
const LicenceManagement = lazyPage(() => import('./pages/assets/LicenceManagement'));
const AssetsInventory = lazyNamed(() => import('./pages/assets/AssetsSections'), 'AssetsInventory');
const AssetsLicenses = lazyNamed(() => import('./pages/assets/AssetsSections'), 'AssetsLicenses');
const AssetsServers = lazyNamed(() => import('./pages/assets/AssetsSections'), 'AssetsServers');
const AssetsWarranty = lazyNamed(() => import('./pages/assets/AssetsSections'), 'AssetsWarranty');
const ResourcesDashboard = lazyPage(() => import('./pages/resources/ResourcesDashboard'));
const ResourcesEngagement = lazyPage(() => import('./pages/resources/ResourcesEngagement'));
const ResourcesUtilization = lazyPage(() => import('./pages/resources/ResourcesUtilization'));
const ResourcesBench = lazyPage(() => import('./pages/resources/ResourcesBench'));
const ResourcesAllocations = lazyPage(() => import('./pages/resources/ResourcesAllocations'));
const ResourcesSchedule = lazyPage(() => import('./pages/resources/ResourcesSchedule'));
const ResourcesForecast = lazyPage(() => import('./pages/resources/ResourcesForecast'));
const ResourcesConflicts = lazyPage(() => import('./pages/resources/ResourcesConflicts'));
const ResourcesTeam = lazyPage(() => import('./pages/resources/ResourcesTeam'));
const ResourcesTeams = lazyPage(() => import('./pages/resources/ResourcesTeams'));
const DocsHome = lazyPage(() => import('./pages/docs/DocsHome'));
const DocsSpace = lazyPage(() => import('./pages/docs/DocsSpace'));
const ProjectDocs = lazyPage(() => import('./pages/ProjectDocs'));
const ProcurementDashboard = lazyPage(() => import('./pages/procurement/ProcurementDashboard'));
const ProcurementRequests = lazyNamed(() => import('./pages/procurement/ProcurementRequests'), 'ProcurementRequests');
const ProcurementVendors = lazyNamed(() => import('./pages/procurement/ProcurementSections'), 'ProcurementVendors');
const ProcurementPos = lazyNamed(() => import('./pages/procurement/ProcurementSections'), 'ProcurementPos');
const ProcurementLicenses = lazyNamed(() => import('./pages/procurement/ProcurementSections'), 'ProcurementLicenses');
const DocumentsDashboard = lazyPage(() => import('./pages/documents/DocumentsDashboard'));
const DocumentsProposals = lazyNamed(() => import('./pages/documents/DocumentsSections'), 'DocumentsProposals');
const DocumentsSows = lazyNamed(() => import('./pages/documents/DocumentsSections'), 'DocumentsSows');
const DocumentsPolicies = lazyNamed(() => import('./pages/documents/DocumentsSections'), 'DocumentsPolicies');
const DocumentsTemplates = lazyNamed(() => import('./pages/documents/DocumentsSections'), 'DocumentsTemplates');
const DocumentsOther = lazyNamed(() => import('./pages/documents/DocumentsSections'), 'DocumentsOther');
const CalendarDashboard = lazyPage(() => import('./pages/calendar/CalendarDashboard'));
const CalendarMeetings = lazyNamed(() => import('./pages/calendar/CalendarSections'), 'CalendarMeetings');
const CalendarDemos = lazyNamed(() => import('./pages/calendar/CalendarSections'), 'CalendarDemos');
const CalendarReviews = lazyNamed(() => import('./pages/calendar/CalendarSections'), 'CalendarReviews');
const CalendarStandups = lazyNamed(() => import('./pages/calendar/CalendarSections'), 'CalendarStandups');
const CalendarOtherEvents = lazyNamed(() => import('./pages/calendar/CalendarSections'), 'CalendarOtherEvents');
const MonitorProjects = lazyPage(() => import('./pages/monitor/MonitorProjects'));
const MonitorWorkspace = lazyPage(() => import('./pages/monitor/MonitorWorkspace'));
const MonitorOverview = lazyPage(() => import('./pages/monitor/MonitorOverview'));
const MonitorSetup = lazyPage(() => import('./pages/monitor/MonitorSetup'));
const MonitorTelemetry = lazyPage(() => import('./pages/monitor/MonitorTelemetry'));
const MonitorAlerts = lazyPage(() => import('./pages/monitor/MonitorAlerts'));
const MonitorServers = lazyPage(() => import('./pages/monitor/MonitorServers'));
const MonitorPerformance = lazyPage(() => import('./pages/monitor/MonitorPerformance'));
const MonitorDeploys = lazyPage(() => import('./pages/monitor/MonitorDeploys'));
const MonitorSlos = lazyPage(() => import('./pages/monitor/MonitorSlos'));
const MonitorMaintenance = lazyPage(() => import('./pages/monitor/MonitorMaintenance'));
const MonitorSecurity = lazyPage(() => import('./pages/monitor/MonitorSecurity'));
const MonitorMobile = lazyPage(() => import('./pages/monitor/MonitorMobile'));
const MonitorUptimeReports = lazyPage(() => import('./pages/monitor/MonitorUptimeReports'));
const MonitorPagePerformance = lazyPage(() => import('./pages/monitor/MonitorPagePerformance'));
const PublicSign = lazyPage(() => import('./pages/PublicSign'));
const ContractLinkSign = lazyPage(() => import('./pages/ContractLinkSign'));
const PublicQuote = lazyPage(() => import('./pages/PublicQuote'));
const PublicCareers = lazyNamed(() => import('./pages/PublicHiring'), 'PublicCareers');
const PublicOffer = lazyNamed(() => import('./pages/PublicHiring'), 'PublicOffer');
const PublicPayslip = lazyPage(() => import('./pages/PublicPayslip'));
const PortalQuotes = lazyPage(() => import('./pages/portal/PortalQuotes'));
const PortalAgreements = lazyPage(() => import('./pages/portal/PortalAgreements'));
const PortalMyAgreements = lazyPage(() => import('./pages/portal/PortalMyAgreements'));
const PortalInvoices = lazyPage(() => import('./pages/portal/PortalInvoices'));
const PortalRequirements = lazyPage(() => import('./pages/portal/PortalRequirements'));
const PortalReleaseNotes = lazyPage(() => import('./pages/portal/PortalReleaseNotes'));
const ProjectRequirements = lazyPage(() => import('./pages/ProjectRequirements'));

function PortalResetPasswordRedirect() {
  const [params] = useSearchParams();
  const q = params.toString();
  return <Navigate to={q ? `/reset-password?${q}` : '/reset-password'} replace />;
}

function AppRoutes() {
  return (
    <PageSuspense full>
    <Routes>
      <Route
        path="/login"
        element={
          <GuestRoute allowOAuthCallback>
            <Login />
          </GuestRoute>
        }
      />
      <Route path="/auth/oauth-callback" element={<OAuthCallback />} />
      <Route path="/auth/error" element={<OAuthError />} />
      <Route path="/auth/link" element={<LinkSignIn />} />
      <Route path="/auth/link/confirm" element={<LinkSignInConfirm />} />
      <Route path="/auth/ide" element={<IdeLogin />} />
      <Route path="/auth/mcp" element={<McpAuthorize />} />
      <Route path="/auth/device" element={<DeviceAuthorize />} />
      <Route path="/developers/mcp" element={<McpDocs />} />
      <Route path="/forgot-password" element={<ForgotPassword />} />
      <Route path="/sign/:token" element={<PublicSign />} />
      <Route path="/contract-sign/:token" element={<ContractLinkSign />} />
      <Route path="/quote/:token" element={<PublicQuote />} />
      <Route path="/offer/:token" element={<PublicOffer />} />
      <Route path="/payslip/:token" element={<PublicPayslip />} />
      <Route path="/careers/:slug" element={<PublicCareers />} />
      <Route path="/careers/:slug/verify/:code" element={<PublicLetterCheck />} />
      <Route path="/rate/:token" element={<PublicRate />} />
      <Route path="/status/:slug" element={<PublicStatus />} />
      <Route path="/reset-password" element={<ResetPassword />} />
      <Route path="/not-me" element={<NotMe />} />
      <Route path="/portal/login" element={<Navigate to="/login" replace />} />
      <Route path="/portal/reset-password" element={<PortalResetPasswordRedirect />} />
      <Route path="/register" element={<Register />} />
      <Route path="/join/:token" element={<JoinWorkspace />} />

      {/* Customer Portal routes */}
      <Route element={<PortalRoute />}>
        <Route path="/portal" element={<PortalDashboard />} />
        <Route path="/portal/profile" element={<PortalProfile />} />
        <Route path="/portal/requests" element={<RequestList />} />
        <Route path="/portal/requests/new" element={<NewRequest />} />
        <Route path="/portal/requests/:id" element={<RequestDetail />} />
        <Route path="/portal/team" element={<PortalTeam />} />
        <Route path="/portal/roles" element={<PortalRoles />} />
        <Route path="/portal/projects" element={<PortalProjects />} />
        <Route path="/portal/tickets" element={<PortalTickets />} />
        <Route path="/portal/quotes" element={<PortalQuotes />} />
        <Route path="/portal/agreements" element={<PortalAgreements />} />
        <Route path="/portal/agreements/:id" element={<PortalAgreements />} />
        <Route path="/portal/my-agreements" element={<PortalMyAgreements />} />
        <Route path="/portal/my-agreements/:id" element={<PortalMyAgreements />} />
        <Route path="/portal/invoices" element={<PortalInvoices />} />
        <Route path="/portal/invoices/:id" element={<PortalInvoices />} />
        <Route path="/portal/requirements" element={<PortalRequirements />} />
        <Route path="/portal/tickets/:id" element={<PortalTicketDetail />} />
        <Route path="/portal/approval-queue" element={<PortalApprovalQueue />} />
        <Route path="/portal/status-reports" element={<PortalStatusReports />} />
        <Route path="/portal/release-notes" element={<PortalReleaseNotes />} />
      </Route>

      {/* Atrium internal routes: auth guard, then standalone workspace hub or Project Management shell */}
      <Route element={<TaskflowAuthGuard />}>
        <Route path="/app-settings" element={<StandaloneAppSettings />} />
        <Route path="/no-workspace" element={<NoWorkspace />} />

        {/* Home hub — no sidebar */}
        <Route element={<HomeLayout />}>
          <Route path="/" element={<Home />} />
        </Route>

        {/* Project Management module */}
        <Route element={<PmModuleLayout />}>
        <Route path="/ask" element={<AskPage />} />
        <Route path="/ask/:id" element={<AskPage />} />
        <Route path="/meetings" element={<MeetingNotesPage />} />
        <Route path="/meetings/:id" element={<MeetingNotesPage />} />
        <Route path="/dashboard" element={<Dashboard />} />
        <Route path="/issues" element={<GlobalIssues />} />
        <Route path="/docs" element={<DocsHome />} />
        <Route path="/docs/:spaceKey" element={<DocsSpace />} />
        <Route path="/docs/:spaceKey/pages/:pageId" element={<DocsSpace />} />
        <Route path="/workload" element={<Workload />} />
        <Route path="/estimates" element={<Estimates />} />
        <Route path="/portfolio" element={<Portfolio />} />
        <Route path="/executive" element={<ExecutiveDashboard />} />
        <Route path="/radar" element={<RiskRadar />} />
        <Route path="/guard" element={<ControlGuard />} />
        <Route path="/analytics" element={<Analytics />} />
        <Route path="/audit-logs" element={<AuditLogs />} />
        <Route path="/timesheet" element={<Timesheet />} />
        <Route path="/defect-metrics" element={<DefectMetrics />} />
        <Route path="/performance-report" element={<PerformanceReport />} />
        <Route path="/reports" element={<Reports />} />
        <Route path="/projects" element={<Projects />} />
        <Route path="/project-templates" element={<ProjectTemplates />} />
        <Route path="/project-designation-templates" element={<DesignationTemplates />} />
        <Route path="/projects/:projectId" element={<ProjectLayout />}>
          <Route index element={<Navigate to="dashboard" replace />} />
          <Route path="dashboard" element={<ProjectDashboard />} />
          <Route path="issues" element={<Issues />} />
          <Route path="issues/:ticketId" element={<IssueDetail />} />
          <Route path="link-graph" element={<IssueLinkGraph />} />
          <Route path="import" element={<ProjectImport />} />
          <Route path="ado-sync" element={<ProjectAdoSync />} />
          <Route path="boards" element={<Boards />} />
          <Route path="backlog" element={<Backlog />} />
          <Route path="sprints" element={<Sprints />} />
          <Route path="sprints/:sprintId/report" element={<SprintReport />} />
          <Route path="versions" element={<Versions />} />
          <Route path="trash" element={<IssueTrash />} />
          <Route path="docs" element={<ProjectDocs />} />
          <Route path="gantt" element={<Gantt />} />
          <Route path="roadmap" element={<Roadmap />} />
          <Route path="settings" element={<ProjectSettings />} />
          <Route path="estimate-approvals" element={<EstimateApprovals />} />
          <Route path="test-cases" element={<TestCases />} />
          <Route path="test-plans" element={<TestPlans />} />
          <Route path="test-plans/:planId/cycles/:cycleId/run" element={<TestCycleRun />} />
          <Route path="traceability" element={<Traceability />} />
          <Route path="governance" element={<ProjectGovernance />} />
          <Route path="requirements" element={<ProjectRequirements />} />
          <Route path="defect-metrics" element={<DefectMetrics />} />
          <Route path="flow" element={<FlowReports />} />
          <Route path="templates" element={<IssueTemplatesRecurring />} />
          <Route path="timesheet" element={<Timesheet />} />
        </Route>
        </Route>

        {/* Auth module — users, roles & organization */}
        <Route element={<AuthModuleLayout />}>
          <Route path="/users" element={<Users />} />
          <Route path="/users/:userId/permissions" element={<UserPermissions />} />
          <Route path="/roles" element={<Roles />} />
          <Route path="/roles/access-rules" element={<AccessRules />} />
          <Route path="/roles/exceptions" element={<PermissionExceptions />} />
          <Route path="/roles/:roleId/permissions" element={<RolePermissions />} />
        </Route>

        {/* CRM module */}
        <Route element={<CrmModuleLayout />}>
        <Route path="/crm" element={<CrmDashboard />} />
        <Route path="/crm/accounts" element={<CrmAccounts />} />
        <Route path="/crm/accounts/:id" element={<CrmAccountDetail />} />
        <Route path="/crm/contacts" element={<CrmContacts />} />
        <Route path="/crm/deals" element={<CrmDeals />} />
        <Route path="/crm/deals/:id" element={<CrmDealDetail />} />
        <Route path="/crm/leads" element={<CrmLeads />} />
        <Route path="/crm/leads/new" element={<CrmLeadForm />} />
        <Route path="/crm/leads/:id/edit" element={<CrmLeadForm />} />
        <Route path="/crm/leads/:id" element={<CrmLeadDetail />} />
        <Route path="/crm/quotes" element={<CrmQuotes />} />
        <Route path="/crm/quotes/new" element={<CrmQuoteForm />} />
        <Route path="/crm/quotes/:id/edit" element={<CrmQuoteForm />} />
        <Route path="/crm/quotes/:id" element={<CrmQuoteDetail />} />
        <Route path="/crm/activities" element={<CrmActivities />} />
        <Route path="/crm/follow-ups" element={<CrmFollowUps />} />
        <Route path="/crm/campaigns" element={<CrmCampaigns />} />
        <Route path="/crm/campaigns/:id" element={<CrmCampaignDetail />} />
        <Route path="/crm/contracts" element={<CrmContracts />} />
        <Route path="/crm/settings" element={<CrmSettings />} />
        <Route path="/crm/commissions" element={<CrmCommissions />} />
        <Route path="/crm/email-sync" element={<MailboxSettings />} />
        </Route>

        {/* Service desk module */}
        <Route element={<ServiceModuleLayout />}>
        <Route path="/service" element={<ServiceDashboard />} />
        <Route path="/service/tickets" element={<ServiceDesk />} />
        <Route path="/service/sla" element={<ServiceSla />} />
        <Route path="/service/kb" element={<KnowledgeBase />} />
        <Route path="/service/settings" element={<ServiceSettingsPage />} />
        <Route path="/service/saved-replies" element={<SavedRepliesPage />} />
        </Route>

        {/* HRMS module */}
        <Route element={<HrmsModuleLayout />}>
          <Route path="/hrms" element={<HrmsDashboard />} />
          <Route path="/hrms/employees" element={<HrmsEmployees />} />
          <Route path="/hrms/org-chart" element={<HrmsOrgPlanning />} />
          <Route path="/hrms/job-changes" element={<HrmsJobChanges />} />
          <Route path="/employees/:id" element={<Employee360 />} />
          <Route path="/hrms/attendance" element={<HrmsAttendance />} />
          <Route path="/hrms/shifts" element={<HrmsShifts />} />
          <Route path="/hrms/probation" element={<HrmsProbation />} />
          <Route path="/hrms/documents" element={<HrmsDocuments />} />
          <Route path="/hrms/training" element={<HrmsTraining />} />
          <Route path="/hrms/surveys" element={<HrmsSurveys />} />
          <Route path="/hrms/questions" element={<HrmsQuestions />} />
          <Route path="/hrms/cases" element={<HrmsCases />} />
          <Route path="/hrms/resignations" element={<HrmsResignations />} />
          <Route path="/hrms/leave" element={<HrmsLeave />} />
          <Route path="/hrms/payroll" element={<HrmsPayroll />} />
          <Route path="/hrms/loans" element={<HrmsLoans />} />
          <Route path="/hrms/detail-changes" element={<HrDetailChanges />} />
          <Route path="/hrms/letters" element={<HrLetters />} />
          <Route path="/hrms/tax" element={<HrTaxPlanning />} />
          <Route path="/hrms/settlements" element={<HrmsSettlements />} />
          <Route path="/hrms/settings" element={<HrSettingsPage />} />
          <Route path="/hrms/leave-types" element={<HrLeaveTypesPage />} />
          <Route path="/hrms/holidays" element={<HrHolidaysPage />} />
          <Route path="/hrms/onboarding" element={<HrOnboardingPage />} />
          <Route path="/hrms/hiring-requests" element={<HiringRequestsPage />} />
          <Route path="/hrms/recruitment" element={<HrRecruitmentPage />} />
          <Route path="/hrms/appraisals" element={<HrAppraisalsPage />} />
        </Route>

        {/* Accounts (finance) module */}
        <Route element={<AccountsModuleLayout />}>
          <Route path="/accounts" element={<AccountsDashboard />} />
          <Route path="/accounts/ledger" element={<AccountsLedger />} />
          <Route path="/accounts/invoices" element={<AccountsInvoices />} />
          <Route path="/accounts/expenses" element={<AccountsExpenses />} />
          <Route path="/accounts/reports" element={<AccountsReports />} />
          <Route path="/accounts/statements" element={<FinancialReports />} />
          <Route path="/accounts/opening-balances" element={<OpeningBalances />} />
          <Route path="/accounts/recurring-journals" element={<RecurringJournals />} />
          <Route path="/accounts/journals" element={<Journals />} />
          <Route path="/accounts/bills" element={<VendorBills />} />
          <Route path="/accounts/credit-notes" element={<CreditNotes />} />
          <Route path="/accounts/banking" element={<Banking />} />
          <Route path="/accounts/chart" element={<ChartOfAccounts />} />
          <Route path="/accounts/books-settings" element={<BooksSettings />} />
          <Route path="/cost-usage" element={<CostUsage />} />
        </Route>

        {/* Contracts */}
        <Route element={<ContractsModuleLayout />}>
          <Route path="/contracts" element={<ContractsDashboard />} />
          <Route path="/contracts/msas" element={<ContractsMsas />} />
          <Route path="/contracts/retainers" element={<ContractsRetainers />} />
          <Route path="/contracts/hourly" element={<ContractsHourly />} />
          <Route path="/contracts/renewals" element={<ContractsRenewals />} />
          <Route path="/contracts/slas" element={<ContractsSlas />} />
          <Route path="/contracts/:id" element={<ContractsAgreementDetail />} />
        </Route>

        {/* Billing */}
        <Route element={<BillingModuleLayout />}>
          <Route path="/billing" element={<BillingDashboard />} />
          <Route path="/billing/subscriptions" element={<BillingSubscriptions />} />
          <Route path="/billing/time-to-invoice" element={<BillingTimeToInvoice />} />
          <Route path="/billing/invoices" element={<BillingInvoices />} />
          <Route path="/billing/invoices/new" element={<BillingInvoiceForm />} />
          <Route path="/billing/invoices/:id/edit" element={<BillingInvoiceForm />} />
          <Route path="/billing/invoices/:id" element={<BillingInvoiceDetail />} />
          <Route path="/billing/tax" element={<BillingTax />} />
        </Route>

        {/* Core */}
        <Route element={<CoreModuleLayout />}>
          <Route path="/core" element={<Navigate to="/core/company" replace />} />
          <Route path="/core/company" element={<CoreCompany />} />
          <Route path="/core/members" element={<WorkspaceMembers />} />
          <Route path="/core/currencies" element={<CoreCurrencies />} />
          <Route path="/core/exchange-rates" element={<CoreExchangeRates />} />
          <Route path="/core/reminders" element={<CoreReminders />} />
          <Route path="/core/lists" element={<CoreLists />} />
          <Route path="/core/standard-lists" element={<CoreStandardLists />} />
          <Route path="/core/data-sources" element={<CoreDataSources />} />
          <Route path="/core/modules" element={<CoreModules />} />
          <Route path="/core/preferences" element={<CorePreferences />} />
          <Route path="/core/security" element={<CoreSecurity />} />
          <Route path="/core/ai" element={<CoreAi />} />
          <Route path="/core/ask" element={<CoreAsk />} />
          <Route path="/core/automations" element={<CoreAutomations />} />
          <Route path="/core/automations/new" element={<AutomationEditor />} />
          <Route path="/core/automations/:id" element={<AutomationEditor />} />
          <Route path="/core/announcements" element={<AnnouncementsAdmin />} />
          <Route path="/core/insights" element={<ManagementInsights />} />
        </Route>

        {/* Assets / CMDB */}
        <Route element={<AssetsModuleLayout />}>
          <Route path="/assets" element={<AssetsDashboard />} />
          <Route path="/assets/inventory" element={<AssetsInventory />} />
          <Route path="/assets/licenses" element={<AssetsLicenses />} />
          <Route path="/assets/servers" element={<AssetsServers />} />
          <Route path="/assets/warranty" element={<AssetsWarranty />} />
          <Route path="/assets/cmdb" element={<Cmdb />} />
          <Route path="/assets/changes" element={<Changes />} />
          <Route path="/assets/discovery" element={<Discovery />} />
          <Route path="/assets/lifecycle" element={<Lifecycle />} />
          <Route path="/assets/depreciation" element={<Depreciation />} />
          <Route path="/assets/licence-management" element={<LicenceManagement />} />
          <Route path="/assets/tag/:tag" element={<AssetByTag />} />
        </Route>

        {/* Resources */}
        <Route element={<ResourcesModuleLayout />}>
          <Route path="/resources" element={<ResourcesDashboard />} />
          <Route path="/resources/utilization" element={<ResourcesUtilization />} />
          <Route path="/resources/engagement" element={<ResourcesEngagement />} />
          <Route path="/resources/bench" element={<ResourcesBench />} />
          <Route path="/resources/allocations" element={<ResourcesAllocations />} />
          <Route path="/resources/schedule" element={<ResourcesSchedule />} />
          <Route path="/resources/forecast" element={<ResourcesForecast />} />
          <Route path="/resources/conflicts" element={<ResourcesConflicts />} />
          <Route path="/resources/team" element={<ResourcesTeam />} />
          <Route path="/resources/teams" element={<ResourcesTeams />} />
        </Route>

        {/* Procurement */}
        <Route element={<ProcurementModuleLayout />}>
          <Route path="/procurement" element={<ProcurementDashboard />} />
          <Route path="/procurement/vendors" element={<ProcurementVendors />} />
          <Route path="/procurement/pos" element={<ProcurementPos />} />
          <Route path="/procurement/requests" element={<ProcurementRequests />} />
          <Route path="/procurement/licenses" element={<ProcurementLicenses />} />
        </Route>

        {/* Documents */}
        <Route element={<DocumentsModuleLayout />}>
          <Route path="/documents" element={<DocumentsDashboard />} />
          <Route path="/documents/proposals" element={<DocumentsProposals />} />
          <Route path="/documents/sows" element={<DocumentsSows />} />
          <Route path="/documents/policies" element={<DocumentsPolicies />} />
          <Route path="/documents/templates" element={<DocumentsTemplates />} />
          <Route path="/documents/other" element={<DocumentsOther />} />
        </Route>

        {/* Calendar */}
        <Route element={<CalendarModuleLayout />}>
          <Route path="/calendar" element={<CalendarDashboard />} />
          <Route path="/calendar/meetings" element={<CalendarMeetings />} />
          <Route path="/calendar/demos" element={<CalendarDemos />} />
          <Route path="/calendar/reviews" element={<CalendarReviews />} />
          <Route path="/calendar/standups" element={<CalendarStandups />} />
          <Route path="/calendar/other" element={<CalendarOtherEvents />} />
        </Route>

        {/* Project Monitor */}
        <Route element={<MonitorModuleLayout />}>
          <Route path="/monitor" element={<MonitorProjects />} />
          <Route path="/monitor/status-pages" element={<MonitorStatusPages />} />
          <Route path="/monitor/postmortems" element={<MonitorPostmortems />} />
          <Route path="/monitor/uptime-reports" element={<MonitorUptimeReports />} />
          <Route path="/monitor/:monitorProjectId" element={<MonitorWorkspace />}>
            <Route index element={<MonitorOverview />} />
            <Route path="setup" element={<MonitorSetup />} />
            <Route path="alerts" element={<MonitorAlerts />} />
            <Route path="logs" element={<MonitorTelemetry />} />
            <Route path="errors" element={<MonitorTelemetry />} />
            <Route path="live" element={<MonitorTelemetry />} />
            <Route path="performance" element={<MonitorPerformance />} />
            <Route path="http" element={<MonitorTelemetry />} />
            <Route path="vitals" element={<MonitorPagePerformance />} />
            <Route path="uptime" element={<MonitorTelemetry />} />
            <Route path="releases" element={<MonitorTelemetry />} />
            <Route path="events" element={<MonitorTelemetry />} />
            <Route path="devices" element={<MonitorTelemetry />} />
            <Route path="servers" element={<MonitorServers />} />
            <Route path="deploys" element={<MonitorDeploys />} />
            <Route path="slos" element={<MonitorSlos />} />
            <Route path="maintenance" element={<MonitorMaintenance />} />
            <Route path="security" element={<MonitorSecurity />} />
            <Route path="mobile" element={<MonitorMobile />} />
          </Route>
        </Route>

        {/* Customer portal admin module */}
        <Route element={<PortalAdminModuleLayout />}>
        <Route path="/admin/customer-orgs" element={<CustomerOrgs />} />
        <Route path="/admin/customer-orgs/:id" element={<CustomerOrgDetail />} />
        <Route path="/customers/:id" element={<Customer360 />} />
        <Route path="/admin/customer-requests" element={<CustomerRequestApprovals />} />
        </Route>

        {/* Inbox & profile */}
        <Route element={<InboxModuleLayout />}>
        <Route path="/inbox" element={<Inbox />} />
        <Route path="/approvals" element={<Approvals />} />
        <Route path="/handovers" element={<HandoversPage />} />
        <Route path="/handovers/:id" element={<HandoverDetailPage />} />
        <Route path="/profile" element={<Profile />} />
        <Route path="/profile/notifications" element={<NotificationPreferences />} />
        <Route path="/employees/me" element={<Employee360 />} />
        </Route>

        {/* My Workspace: employee self-service (AUT-403) */}
        <Route element={<MyWorkspaceModuleLayout />}>
        <Route path="/me" element={<SelfService />} />
        <Route path="/me/policies/:id" element={<SelfService />} />
        <Route path="/me/:page" element={<SelfService />} />
        </Route>

        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
    </PageSuspense>
  );
}

function ThemeInit({ children }: { children: React.ReactNode }) {
  useEffect(() => {
    const stored = localStorage.getItem('taskflow_theme');
    if (stored === 'light' || stored === 'dark') {
      document.documentElement.dataset.theme = stored;
    } else if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: light)').matches) {
      document.documentElement.dataset.theme = 'light';
    } else {
      document.documentElement.dataset.theme = 'dark';
    }
  }, []);
  return <>{children}</>;
}

export default function App() {
  return (
    <BrowserRouter>
      <ThemeInit>
        <I18nProvider>
        <AuthProvider>
          <PlatformModulesProvider>
            <BookmarksProvider>
              <AppWithNotifications />
            </BookmarksProvider>
          </PlatformModulesProvider>
        </AuthProvider>
        </I18nProvider>
      </ThemeInit>
    </BrowserRouter>
  );
}

function AppWithNotifications() {
  const { token } = useAuth();
  usePushRegistration(token);
  return (
    <NotificationsProvider token={token}>
      <MonitorInstrumentation />
      <AppDisplayTitle />
      <Suspense fallback={null}>
        <WhatsNewChecker />
      </Suspense>
      <AppRoutes />
      <UploadProgressTray />
    </NotificationsProvider>
  );
}
