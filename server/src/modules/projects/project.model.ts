import mongoose, { Document, Schema } from 'mongoose';

export interface IProjectStatus {
  id: string;
  name: string;
  order: number;
  isClosed?: boolean;
  icon?: string;
  color?: string;
  fontColor?: string;
  /** Work lane id when this status represents in-progress work (e.g. dev, qa) */
  userInLane?: string;
}

export interface IProjectIssueType {
  id: string;
  name: string;
  order: number;
  icon?: string;
  color?: string;
  fontColor?: string;
}

export interface IProjectPriority {
  id: string;
  name: string;
  order: number;
  icon?: string;
  color?: string;
  fontColor?: string;
}

export type CustomFieldType = 'text' | 'number' | 'date' | 'select' | 'multiselect' | 'user' | 'formula';

export interface IProjectCustomField {
  id: string;
  key: string;
  label: string;
  fieldType: CustomFieldType;
  required: boolean;
  options?: string[]; // for select / multiselect
  order: number;
  /** Expression for fieldType formula, e.g. {storyPoints} * 8 or daysBetween({startDate},{dueDate}) */
  formula?: string;
}

export interface IFieldSchemeRule {
  fieldKey: string;
  visible: boolean;
  required?: boolean;
}

export interface IFieldScheme {
  issueTypeId: string;
  rules: IFieldSchemeRule[];
}

export type RuleTrigger =
  | 'issue.created'
  | 'issue.updated'
  | 'estimate.submitted'
  | 'worklog.creating'
  | 'comment.creating';

export type RuleConditionOp = 'eq' | 'neq' | 'exists' | 'gt' | 'in';

export interface IProjectRuleCondition {
  field: string;
  op: RuleConditionOp;
  value?: unknown;
}

export type IProjectRuleAction =
  | { type: 'deny'; message: string; unlessPermission?: string }
  | { type: 'require_approval'; permission: string }
  | { type: 'require_field'; field: string }
  | { type: 'notify'; eventKey: string }
  // Automation actions: applied after the issue is saved (issue.created / issue.updated only).
  | { type: 'assign'; to: string }
  | { type: 'set_status'; status: string }
  | { type: 'set_priority'; priority: string }
  | { type: 'add_label'; label: string }
  | { type: 'notify_users'; to: string[]; message?: string }
  | { type: 'webhook'; url: string; secret?: string };

export interface IProjectRule {
  id: string;
  name: string;
  enabled: boolean;
  order: number;
  mode: 'log' | 'enforce';
  trigger: RuleTrigger;
  conditions: IProjectRuleCondition[];
  actions: IProjectRuleAction[];
}

export type ProjectVersionStatus = 'unreleased' | 'released' | 'archived';

export interface IProjectVersion {
  id: string;
  name: string;
  description?: string;
  releaseDate?: Date;
  status: ProjectVersionStatus;
  order: number;
  /** Environment ids this version is mapped to (for planning / release targeting) */
  mappedEnvironmentIds?: string[];
  /** When this version was released to each environment (ISO date string) */
  releasedAtByEnvironment?: Record<string, string>;
  /** Auto-generated release notes per environment */
  releaseNotesByEnvironment?: Record<string, string>;
}

export interface IProjectEnvironment {
  id: string;
  name: string;
  order: number;
}

export interface IProjectReleaseRule {
  environmentId: string;
  statusName: string; // status to set on issues when releasing to this env
  /** Optional: user id to assign released issues to */
  assigneeId?: string;
  /** Optional: user ids to notify when release happens */
  notifyUserIds?: string[];
  /** Optional: how to notify - email, in_app, third_party */
  notifyChannels?: ('email' | 'in_app' | 'third_party')[];
}

/** One change to a project's schedule, phase or budget (AUT-126). */
export interface IProjectPlanChange {
  at: Date;
  by: mongoose.Types.ObjectId;
  /** Field-level changes; values are ISO dates, numbers, strings or null. */
  changes: Array<{ field: string; from: unknown; to: unknown }>;
  reason?: string;
}

export interface IProject extends Document {
  name: string;
  key: string;
  description: string;
  lead: mongoose.Types.ObjectId;
  archived: boolean;
  /** When and by whom the project was archived (AUT-122); cleared on restore. */
  archivedAt?: Date | null;
  archivedBy?: mongoose.Types.ObjectId | null;
  /** TaskFlow workspace (internal organization) */
  taskflowOrganizationId?: mongoose.Types.ObjectId;
  /** Optional link to a customer portal org (client) */
  orgId?: mongoose.Types.ObjectId;
  /** Optional link to CRM account */
  crmAccountId?: mongoose.Types.ObjectId;
  nextIssueNumber: number;
  githubRepo?: string | null;
  /** Days a deleted issue stays in the trash (AUT-121). */
  issueTrashDays?: number;
  /** This project's own health rules, over the workspace's (AUT-243). Only what was set here. */
  healthRules?: Record<string, number | boolean>;
  githubMergedStatus?: string | null;
  statuses: IProjectStatus[];
  /** Status id new issues start in; when unset, the first open status (AUT-72, see shared/projectStatuses). */
  defaultStatusId?: string | null;
  issueTypes: IProjectIssueType[];
  priorities: IProjectPriority[];
  customFields: IProjectCustomField[];
  /** Per issue-type visibility and required overrides for custom fields */
  fieldSchemes: IFieldScheme[];
  versions: IProjectVersion[];
  environments: IProjectEnvironment[];
  releaseRules: IProjectReleaseRule[];
  /** Opt-in estimate approval workflow */
  estimateApprovalEnabled?: boolean;
  /** Global rules mode when estimate approval / rules active */
  rulesEnforcementMode?: 'log' | 'enforce';
  projectRules: IProjectRule[];
  /** Schedule and budget (AUT-126); all optional. */
  startDate?: Date | null;
  targetEndDate?: Date | null;
  /** One of the workspace's project phases. */
  phase?: string | null;
  budgetHours?: number | null;
  budgetAmount?: number | null;
  budgetCurrency?: string | null;
  /** Who changed the schedule or budget, when, and why; newest last. */
  planChanges?: IProjectPlanChange[];
  createdAt: Date;
  updatedAt: Date;
}

const projectStatusSchema = new Schema<IProjectStatus>(
  {
    id: { type: String, required: true },
    name: { type: String, required: true },
    order: { type: Number, required: true },
    isClosed: { type: Boolean, default: undefined },
    icon: { type: String, default: undefined },
    color: { type: String, default: undefined },
    fontColor: { type: String, default: undefined },
    userInLane: { type: String, default: undefined },
  },
  { _id: false }
);

const projectIssueTypeSchema = new Schema<IProjectIssueType>(
  {
    id: { type: String, required: true },
    name: { type: String, required: true },
    order: { type: Number, required: true },
    icon: { type: String, default: undefined },
    color: { type: String, default: undefined },
    fontColor: { type: String, default: undefined },
  },
  { _id: false }
);

const projectPrioritySchema = new Schema<IProjectPriority>(
  {
    id: { type: String, required: true },
    name: { type: String, required: true },
    order: { type: Number, required: true },
    icon: { type: String, default: undefined },
    color: { type: String, default: undefined },
    fontColor: { type: String, default: undefined },
  },
  { _id: false }
);

const projectCustomFieldSchema = new Schema<IProjectCustomField>(
  {
    id: { type: String, required: true },
    key: { type: String, required: true },
    label: { type: String, required: true },
    fieldType: {
      type: String,
      enum: ['text', 'number', 'date', 'select', 'multiselect', 'user', 'formula'],
      required: true,
    },
    required: { type: Boolean, default: false },
    options: { type: [String], default: undefined },
    order: { type: Number, required: true },
    formula: { type: String, default: undefined },
  },
  { _id: false }
);

const fieldSchemeRuleSchema = new Schema(
  {
    fieldKey: { type: String, required: true },
    visible: { type: Boolean, required: true },
    required: { type: Boolean, default: undefined },
  },
  { _id: false }
);

const fieldSchemeSchema = new Schema(
  {
    issueTypeId: { type: String, required: true },
    rules: { type: [fieldSchemeRuleSchema], default: [] },
  },
  { _id: false }
);

const projectVersionSchema = new Schema<IProjectVersion>(
  {
    id: { type: String, required: true },
    name: { type: String, required: true },
    description: { type: String, default: '' },
    releaseDate: { type: Date },
    status: { type: String, enum: ['unreleased', 'released', 'archived'], required: true, default: 'unreleased' },
    order: { type: Number, required: true },
    mappedEnvironmentIds: { type: [String], default: undefined },
    releasedAtByEnvironment: { type: Schema.Types.Mixed, default: undefined },
    releaseNotesByEnvironment: { type: Schema.Types.Mixed, default: undefined },
  },
  { _id: false }
);

const projectEnvironmentSchema = new Schema<IProjectEnvironment>(
  { id: { type: String, required: true }, name: { type: String, required: true }, order: { type: Number, required: true } },
  { _id: false }
);

const projectReleaseRuleSchema = new Schema<IProjectReleaseRule>(
  {
    environmentId: { type: String, required: true },
    statusName: { type: String, required: true },
    assigneeId: { type: String, default: undefined },
    notifyUserIds: { type: [String], default: undefined },
    notifyChannels: { type: [String], enum: ['email', 'in_app', 'third_party'], default: undefined },
  },
  { _id: false }
);

const projectRuleSchema = new Schema(
  {
    id: { type: String, required: true },
    name: { type: String, required: true },
    enabled: { type: Boolean, default: true },
    order: { type: Number, default: 0 },
    mode: { type: String, enum: ['log', 'enforce'], default: 'enforce' },
    trigger: {
      type: String,
      enum: ['issue.created', 'issue.updated', 'estimate.submitted', 'worklog.creating', 'comment.creating'],
      required: true,
    },
    conditions: { type: [Schema.Types.Mixed], default: [] },
    actions: { type: [Schema.Types.Mixed], default: [] },
  },
  { _id: false }
);

const planChangeSchema = new Schema(
  {
    at: { type: Date, required: true },
    by: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    changes: { type: [Schema.Types.Mixed], default: [] },
    reason: { type: String, default: undefined },
  },
  { _id: false }
);

const projectSchema = new Schema<IProject>(
  {
    name: { type: String, required: true },
    key: { type: String, required: true, uppercase: true },
    description: { type: String, default: '' },
    lead: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    archived: { type: Boolean, default: false, index: true },
    archivedAt: { type: Date, default: null },
    archivedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', default: null, index: true },
    orgId: { type: Schema.Types.ObjectId, ref: 'CustomerOrg', default: null },
    crmAccountId: { type: Schema.Types.ObjectId, ref: 'CrmAccount', default: null, index: true },
    // Last number given out: creating an issue increments it and uses the result, so the first key is -1.
    nextIssueNumber: { type: Number, default: 0 },
    githubRepo: { type: String, lowercase: true, trim: true, default: null, index: true },
    issueTrashDays: { type: Number, default: 30, min: 1, max: 365 },
    healthRules: { type: Schema.Types.Mixed, default: undefined },
    githubMergedStatus: { type: String, default: null },
    statuses: { type: [projectStatusSchema], default: undefined },
    defaultStatusId: { type: String, default: null },
    issueTypes: { type: [projectIssueTypeSchema], default: undefined },
    priorities: { type: [projectPrioritySchema], default: undefined },
    customFields: { type: [projectCustomFieldSchema], default: undefined },
    fieldSchemes: { type: [fieldSchemeSchema], default: [] },
    versions: { type: [projectVersionSchema], default: undefined },
    environments: { type: [projectEnvironmentSchema], default: undefined },
    releaseRules: { type: [projectReleaseRuleSchema], default: undefined },
    estimateApprovalEnabled: { type: Boolean, default: false },
    rulesEnforcementMode: { type: String, enum: ['log', 'enforce'], default: 'enforce' },
    projectRules: { type: [projectRuleSchema], default: [] },
    startDate: { type: Date, default: null },
    targetEndDate: { type: Date, default: null },
    phase: { type: String, default: null },
    budgetHours: { type: Number, default: null, min: 0 },
    budgetAmount: { type: Number, default: null, min: 0 },
    budgetCurrency: { type: String, default: null, uppercase: true, trim: true },
    planChanges: { type: [planChangeSchema], default: undefined },
  },
  { timestamps: true }
);

/** Unique project key per TaskFlow organization (legacy rows without org are not in this index). */
projectSchema.index(
  { taskflowOrganizationId: 1, key: 1 },
  {
    unique: true,
    // Use $type only — `$ne: null` is rewritten to `$not` and is not allowed in partial indexes on some MongoDB versions.
    partialFilterExpression: { taskflowOrganizationId: { $type: 'objectId' } },
  }
);

// Documents for it default to this legal entity (AUT-195).
projectSchema.add({ legalEntityId: { type: Schema.Types.ObjectId, ref: 'LegalEntity' } } as never);
export const Project = mongoose.model<IProject>('Project', projectSchema);
