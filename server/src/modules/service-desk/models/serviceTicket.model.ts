import mongoose, { Document, Schema } from 'mongoose';

export type ServiceTicketStatus = 'open' | 'pending' | 'in_progress' | 'resolved' | 'closed';
export type ServiceTicketPriority = 'low' | 'medium' | 'high' | 'urgent';

export interface IServiceTicketComment {
  authorId?: mongoose.Types.ObjectId;
  authorName?: string;
  body: string;
  internal: boolean;
  createdAt: Date;
}

/** One step in a ticket's escalation history (AUT-45). Entries are only ever appended. */
export interface IServiceTicketEscalation {
  /** manual = an agent moved it, auto = before an SLA breach, defect = raised as a project issue */
  kind: 'manual' | 'auto' | 'defect';
  fromLevel?: string;
  toLevel?: string;
  reason?: string;
  /** Auto escalations: which SLA clock and its due time, so each clock escalates a ticket only once. */
  trigger?: 'sla_response' | 'sla_resolution';
  dueAt?: Date;
  fromAssigneeId?: mongoose.Types.ObjectId;
  toAssigneeId?: mongoose.Types.ObjectId;
  issueId?: mongoose.Types.ObjectId;
  issueKey?: string;
  byId?: mongoose.Types.ObjectId;
  byName?: string;
  at: Date;
}

export interface IServiceTicket extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  accountId?: mongoose.Types.ObjectId;
  contactId?: mongoose.Types.ObjectId;
  contractId?: mongoose.Types.ObjectId;
  projectId?: mongoose.Types.ObjectId;
  customerOrgId?: mongoose.Types.ObjectId;
  /** false = internal: never shown in the customer portal, and no replies, updates or rating requests go out (AUT-101). */
  customerVisible?: boolean;
  subject: string;
  description?: string;
  status: ServiceTicketStatus;
  priority: ServiceTicketPriority;
  queue: string;
  assigneeId?: mongoose.Types.ObjectId;
  slaPolicyId?: mongoose.Types.ObjectId;
  firstResponseDueAt?: Date;
  resolutionDueAt?: Date;
  firstRespondedAt?: Date;
  resolvedAt?: Date;
  customerRequestId?: mongoose.Types.ObjectId;
  linkedIssueId?: mongoose.Types.ObjectId;
  workClassification?: 'billable_change' | 'fix';
  /** Origin channel — e.g. whatsapp_pa for the PA WhatsApp bot */
  source?: string;
  requesterEmail?: string;
  requesterName?: string;
  emailRef?: string;
  /** The support mailbox an email ticket came in on; replies go out from it (AUT-250). */
  mailboxId?: mongoose.Types.ObjectId;
  mergedIntoId?: mongoose.Types.ObjectId;
  whatsappGroupId?: string;
  whatsappMessageId?: string;
  supportConversationId?: string;
  aiAnalysis?: Record<string, unknown>;
  qaAnalysis?: Record<string, unknown>;
  csatScore?: number;
  csatComment?: string;
  /** Key of the support level (Service settings → Support levels) currently handling the ticket. */
  supportLevel?: string;
  escalations: IServiceTicketEscalation[];
  comments: IServiceTicketComment[];
  /** Configuration items and assets this ticket is about (AUT-208). */
  affectedCiIds?: mongoose.Types.ObjectId[];
  affectedAssetIds?: mongoose.Types.ObjectId[];
  /** An incident: opened for an item, by hand or by Monitor, and the parent of the tickets it groups (AUT-208). */
  isIncident?: boolean;
  /** Set on an incident Monitor opened, so later signals append to it instead of opening another. */
  incidentKey?: string;
  parentTicketId?: mongoose.Types.ObjectId;
  /** Support for this customer ends on this day: the renewal of the contract was lost (AUT-299). */
  supportEndsOn?: Date;
  supportEndsContractId?: mongoose.Types.ObjectId;
  createdBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const ticketCommentSchema = new Schema<IServiceTicketComment>(
  {
    authorId: { type: Schema.Types.ObjectId, ref: 'User' },
    authorName: { type: String },
    body: { type: String, required: true },
    internal: { type: Boolean, default: false },
    createdAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const ticketEscalationSchema = new Schema<IServiceTicketEscalation>(
  {
    kind: { type: String, enum: ['manual', 'auto', 'defect'], required: true },
    fromLevel: { type: String },
    toLevel: { type: String },
    reason: { type: String },
    trigger: { type: String, enum: ['sla_response', 'sla_resolution'] },
    dueAt: { type: Date },
    fromAssigneeId: { type: Schema.Types.ObjectId, ref: 'User' },
    toAssigneeId: { type: Schema.Types.ObjectId, ref: 'User' },
    issueId: { type: Schema.Types.ObjectId, ref: 'Issue' },
    issueKey: { type: String },
    byId: { type: Schema.Types.ObjectId, ref: 'User' },
    byName: { type: String },
    at: { type: Date, default: Date.now },
  },
  { _id: false }
);

const serviceTicketSchema = new Schema<IServiceTicket>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    accountId: { type: Schema.Types.ObjectId, ref: 'CrmAccount', index: true },
    contactId: { type: Schema.Types.ObjectId, ref: 'CrmContact', index: true },
    contractId: { type: Schema.Types.ObjectId, ref: 'CrmContract' },
    projectId: { type: Schema.Types.ObjectId, ref: 'Project', index: true },
    customerOrgId: { type: Schema.Types.ObjectId, ref: 'CustomerOrg', index: true },
    customerVisible: { type: Boolean, default: true },
    subject: { type: String, required: true, trim: true },
    description: { type: String },
    status: { type: String, enum: ['open', 'pending', 'in_progress', 'resolved', 'closed'], default: 'open' },
    priority: { type: String, enum: ['low', 'medium', 'high', 'urgent'], default: 'medium' },
    queue: { type: String, default: 'general' },
    assigneeId: { type: Schema.Types.ObjectId, ref: 'User' },
    slaPolicyId: { type: Schema.Types.ObjectId, ref: 'SlaPolicy' },
    firstResponseDueAt: { type: Date },
    resolutionDueAt: { type: Date },
    firstRespondedAt: { type: Date },
    resolvedAt: { type: Date },
    customerRequestId: { type: Schema.Types.ObjectId, ref: 'CustomerRequest' },
    linkedIssueId: { type: Schema.Types.ObjectId, ref: 'Issue' },
    workClassification: { type: String, enum: ['billable_change', 'fix'] },
    source: { type: String, default: undefined, index: true },
    /** Email-sourced tickets: who to reply to, and the token that threads replies (`[TKT-xxxxxxxx]`). */
    requesterEmail: { type: String, lowercase: true, trim: true },
    requesterName: { type: String, trim: true },
    emailRef: { type: String, index: true, sparse: true },
    mailboxId: { type: Schema.Types.ObjectId, ref: 'SupportMailbox' },
    mergedIntoId: { type: Schema.Types.ObjectId, ref: 'ServiceTicket' },
    whatsappGroupId: { type: String, default: undefined, index: true },
    whatsappMessageId: { type: String, default: undefined },
    supportConversationId: { type: String, default: undefined, index: true },
    aiAnalysis: { type: Schema.Types.Mixed },
    qaAnalysis: { type: Schema.Types.Mixed },
    csatScore: { type: Number, min: 1, max: 5 },
    csatComment: { type: String },
    supportLevel: { type: String },
    escalations: { type: [ticketEscalationSchema], default: [] },
    comments: { type: [ticketCommentSchema], default: [] },
    affectedCiIds: { type: [{ type: Schema.Types.ObjectId, ref: 'CmdbCi' }], default: undefined, index: true },
    affectedAssetIds: { type: [{ type: Schema.Types.ObjectId, ref: 'Asset' }], default: undefined, index: true },
    isIncident: { type: Boolean, default: undefined },
    incidentKey: { type: String },
    parentTicketId: { type: Schema.Types.ObjectId, ref: 'ServiceTicket', index: true },
    supportEndsOn: { type: Date },
    supportEndsContractId: { type: Schema.Types.ObjectId, ref: 'CrmContract', index: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

serviceTicketSchema.index({ taskflowOrganizationId: 1, status: 1, queue: 1 });

// SLA reminders scan open tickets by due times.
serviceTicketSchema.index({ status: 1, firstResponseDueAt: 1 });
serviceTicketSchema.index({ status: 1, resolutionDueAt: 1 });
// Automatic escalation scans open tickets of one workspace by level.
serviceTicketSchema.index({ taskflowOrganizationId: 1, supportLevel: 1, status: 1 });

export const ServiceTicket = mongoose.model<IServiceTicket>('ServiceTicket', serviceTicketSchema);
