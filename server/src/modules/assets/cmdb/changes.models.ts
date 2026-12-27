import mongoose, { Document, Schema } from 'mongoose';

/** Change management on configuration items (AUT-209). */

export const CHANGE_TYPES = ['standard', 'normal', 'emergency'] as const;
export type ChangeType = (typeof CHANGE_TYPES)[number];
export const CHANGE_RISKS = ['low', 'medium', 'high'] as const;
export type ChangeRisk = (typeof CHANGE_RISKS)[number];
export const CHANGE_STATUSES = ['draft', 'pending_approval', 'approved', 'rejected', 'in_progress', 'closed', 'cancelled'] as const;
export type ChangeStatus = (typeof CHANGE_STATUSES)[number];
export const CHANGE_RESULTS = ['successful', 'failed', 'rolled_back'] as const;
export type ChangeResult = (typeof CHANGE_RESULTS)[number];

export interface ICmdbChange extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  /** CHG-0001, from the workspace counter. */
  changeKey: string;
  title: string;
  description?: string;
  type: ChangeType;
  templateId?: mongoose.Types.ObjectId;
  ciIds: mongoose.Types.ObjectId[];
  risk: ChangeRisk;
  /** What the impact view showed when the change was saved: how many items, customers and open tickets. */
  impactSummary?: { items: number; customers: number; customerNames: string[]; openTickets: number };
  plan?: string;
  testPlan?: string;
  rollbackPlan?: string;
  plannedStart?: Date;
  plannedEnd?: Date;
  implementerId?: mongoose.Types.ObjectId;
  status: ChangeStatus;
  requestedBy: mongoose.Types.ObjectId;
  submittedAt?: Date;
  decidedBy?: mongoose.Types.ObjectId;
  decidedAt?: Date;
  decisionNote?: string;
  startedAt?: Date;
  closedAt?: Date;
  result?: ChangeResult;
  closeNote?: string;
  createdAt: Date;
  updatedAt: Date;
}

const changeSchema = new Schema<ICmdbChange>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    changeKey: { type: String, required: true },
    title: { type: String, required: true, trim: true },
    description: { type: String },
    type: { type: String, enum: CHANGE_TYPES, default: 'normal' },
    templateId: { type: Schema.Types.ObjectId, ref: 'CmdbChangeTemplate' },
    ciIds: { type: [{ type: Schema.Types.ObjectId, ref: 'CmdbCi' }], default: [], index: true },
    risk: { type: String, enum: CHANGE_RISKS, default: 'medium' },
    impactSummary: {
      type: { _id: false, items: Number, customers: Number, customerNames: [String], openTickets: Number },
      default: undefined,
    },
    plan: { type: String },
    testPlan: { type: String },
    rollbackPlan: { type: String },
    plannedStart: { type: Date, index: true },
    plannedEnd: { type: Date },
    implementerId: { type: Schema.Types.ObjectId, ref: 'User' },
    status: { type: String, enum: CHANGE_STATUSES, default: 'draft', index: true },
    requestedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    submittedAt: { type: Date },
    decidedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    decidedAt: { type: Date },
    decisionNote: { type: String },
    startedAt: { type: Date },
    closedAt: { type: Date },
    result: { type: String, enum: CHANGE_RESULTS },
    closeNote: { type: String },
  },
  { timestamps: true }
);
changeSchema.index({ taskflowOrganizationId: 1, changeKey: 1 }, { unique: true });

export const CmdbChange = mongoose.model<ICmdbChange>('CmdbChange', changeSchema);

/** A pre-approved standard change: changes made from it skip approval. */
export interface ICmdbChangeTemplate extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  name: string;
  description?: string;
  plan?: string;
  testPlan?: string;
  rollbackPlan?: string;
  /** Item types it may be used on; empty = any. */
  ciTypeKeys: string[];
  active: boolean;
  createdBy?: mongoose.Types.ObjectId;
}

const templateSchema = new Schema<ICmdbChangeTemplate>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    name: { type: String, required: true, trim: true },
    description: { type: String },
    plan: { type: String },
    testPlan: { type: String },
    rollbackPlan: { type: String },
    ciTypeKeys: { type: [String], default: [] },
    active: { type: Boolean, default: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

export const CmdbChangeTemplate = mongoose.model<ICmdbChangeTemplate>('CmdbChangeTemplate', templateSchema);

/** Workspace change settings: freeze periods, and how long after a change an incident counts as possibly caused by it. */
export interface ICmdbChangeSettings extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  freezePeriods: Array<{ name: string; start: Date; end: Date }>;
  incidentWindowHours: number;
}

const settingsSchema = new Schema<ICmdbChangeSettings>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true },
    freezePeriods: { type: [{ _id: false, name: String, start: Date, end: Date }], default: [] },
    incidentWindowHours: { type: Number, default: 24, min: 1, max: 720 },
  },
  { timestamps: true }
);

export const CmdbChangeSettings = mongoose.model<ICmdbChangeSettings>('CmdbChangeSettings', settingsSchema);
