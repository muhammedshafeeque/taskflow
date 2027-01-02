/**
 * Models with no workspace field and no required workspace parent, each with the reason it is shared
 * (AUT-338). modelInventory.test.ts fails when a model is missing here, so a new one has to be scoped
 * or listed with its reason.
 */
export const UNSCOPED_MODELS: Record<string, string> = {
  // Platform-wide reference data and settings, the same for every workspace.
  AppUpdate: 'release notes shipped with the app',
  Country: 'reference data',
  Currency: 'reference data',
  HsnSacCode: 'reference data',
  HsnSacLoad: 'reference data load state',
  IfscBranch: 'reference data',
  IfscLoad: 'reference data load state',
  PostalCode: 'reference data',
  PublicHoliday: 'reference data: public holidays by country, state and year (AUT-417)',
  ReferenceDataState: 'reference data load state',
  Region: 'reference data',
  SkillFileLoad: 'reference data load state',
  StandardSkill: 'reference data',
  StandardSoftware: 'reference data',
  PlatformModuleSettings: 'platform kill switches',
  PlatformSettings: 'platform settings',
  Organization: 'the workspace itself',
  // A person's own records, which follow them across workspaces.
  User: 'a person, who can belong to several workspaces',
  AuthOneTime: 'sign-in codes and caches',
  AuthSession: 'a person’s sign-in session',
  KnownDevice: 'a person’s devices',
  Passkey: 'a person’s passkeys',
  PushSubscription: 'a person’s browser for push',
  NotificationPreference: 'a person’s choices',
  TimesheetPreference: 'a person’s choices',
  UserUpdateAcknowledgement: 'which release notes a person has read',
  Notification: 'a person’s notifications (links carry the workspace)',
  InboxMessage: 'a person’s inbox (links carry the workspace)',
  McpOAuthClient: 'an app registered to connect over MCP',
  // Shared machinery.
  AutomationClaim: 'job lock',
  AutomationUsage: 'usage counter keyed by workspace id',
  RateLimitCounter: 'rate limit counter',
  ReminderLog: 'reminder lock keyed by record',
  SupportMailSeen: 'mail ids already read',
  UsageEvent: 'usage counter keyed by workspace id',
  MonitorWhatsappCounter: 'hourly WhatsApp alert counter keyed by Monitor project id (AUT-421)',
};
