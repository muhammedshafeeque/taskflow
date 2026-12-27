import mongoose, { Document, Schema } from 'mongoose';

/**
 * CMDB (AUT-207): configuration item types are data, kept per workspace, each with its own fields.
 * Configuration items (CIs) carry values for those fields, and typed relations between CIs drive the impact view.
 */

export const CI_FIELD_TYPES = ['text', 'number', 'date', 'list', 'secret_ref'] as const;
export type CiFieldType = (typeof CI_FIELD_TYPES)[number];

export interface ICiFieldDef {
  key: string;
  label: string;
  type: CiFieldType;
  /** Choices for a list field. */
  options?: string[];
  required?: boolean;
}

export interface ICmdbCiType extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  key: string;
  name: string;
  description?: string;
  /** A date field whose value is when the item expires (certificates, domains); it drives expiry reminders. */
  expiryField?: string;
  fields: ICiFieldDef[];
  /** One of the starter types every workspace gets; it can be edited but not deleted while CIs use it. */
  builtIn: boolean;
  createdBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const fieldDefSchema = new Schema<ICiFieldDef>(
  {
    key: { type: String, required: true, trim: true },
    label: { type: String, required: true, trim: true },
    type: { type: String, enum: CI_FIELD_TYPES, required: true },
    options: { type: [String], default: undefined },
    required: { type: Boolean, default: false },
  },
  { _id: false }
);

const ciTypeSchema = new Schema<ICmdbCiType>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    key: { type: String, required: true, trim: true },
    name: { type: String, required: true, trim: true },
    description: { type: String, trim: true },
    expiryField: { type: String, trim: true },
    fields: { type: [fieldDefSchema], default: [] },
    builtIn: { type: Boolean, default: false },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);
ciTypeSchema.index({ taskflowOrganizationId: 1, key: 1 }, { unique: true });

export const CmdbCiType = mongoose.model<ICmdbCiType>('CmdbCiType', ciTypeSchema);

export const CI_LIFECYCLE = ['planned', 'active', 'maintenance', 'retired'] as const;
export type CiLifecycle = (typeof CI_LIFECYCLE)[number];

export interface ICmdbCi extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  /** CI-0001, from the workspace counter. */
  ciKey: string;
  name: string;
  typeId: mongoose.Types.ObjectId;
  /** Copied from the type so lists and filters don't need a join. */
  typeKey: string;
  attributes: Record<string, unknown>;
  lifecycle: CiLifecycle;
  /** A project environment name, or free text. */
  environment?: string;
  ownerTeamId?: mongoose.Types.ObjectId;
  /** The hardware asset this CI is, when it is one (a server or laptop). */
  assetId?: mongoose.Types.ObjectId;
  /** Customers that use it. */
  customerOrgIds: mongoose.Types.ObjectId[];
  projectIds: mongoose.Types.ObjectId[];
  /** From the type's expiry field, kept here so reminders can query it. */
  expiresOn?: Date;
  /** Monitor apps and environments whose alerts, errors and uptime failures belong to this item (AUT-208). */
  monitorAppIds: mongoose.Types.ObjectId[];
  monitorEnvironmentIds: mongoose.Types.ObjectId[];
  /** Open (or add to) one incident ticket on this item when Monitor reports trouble. */
  autoIncident: boolean;
  /** Hostname, kept lower case, for matching discovery reports (AUT-210). */
  hostname?: string;
  notes?: string;
  createdBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const ciSchema = new Schema<ICmdbCi>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    ciKey: { type: String, required: true, trim: true },
    name: { type: String, required: true, trim: true },
    typeId: { type: Schema.Types.ObjectId, ref: 'CmdbCiType', required: true, index: true },
    typeKey: { type: String, required: true },
    attributes: { type: Schema.Types.Mixed, default: {} },
    lifecycle: { type: String, enum: CI_LIFECYCLE, default: 'active', index: true },
    environment: { type: String, trim: true },
    ownerTeamId: { type: Schema.Types.ObjectId, ref: 'ResourceTeam' },
    assetId: { type: Schema.Types.ObjectId, ref: 'Asset', index: true },
    customerOrgIds: { type: [{ type: Schema.Types.ObjectId, ref: 'CustomerOrg' }], default: [] },
    projectIds: { type: [{ type: Schema.Types.ObjectId, ref: 'Project' }], default: [] },
    expiresOn: { type: Date, index: true },
    monitorAppIds: { type: [{ type: Schema.Types.ObjectId, ref: 'MonitorApp' }], default: [] },
    monitorEnvironmentIds: { type: [{ type: Schema.Types.ObjectId, ref: 'MonitorEnvironment' }], default: [] },
    autoIncident: { type: Boolean, default: false },
    hostname: { type: String, trim: true, lowercase: true },
    notes: { type: String },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true, minimize: false }
);
ciSchema.index({ taskflowOrganizationId: 1, ciKey: 1 }, { unique: true });
ciSchema.index({ taskflowOrganizationId: 1, customerOrgIds: 1 });
ciSchema.index({ taskflowOrganizationId: 1, hostname: 1 });
ciSchema.index({ taskflowOrganizationId: 1, monitorAppIds: 1 });
ciSchema.index({ taskflowOrganizationId: 1, monitorEnvironmentIds: 1 });

export const CmdbCi = mongoose.model<ICmdbCi>('CmdbCi', ciSchema);

/** Read from → to: "web-01 runs_on vm-host", "portal depends_on db-01", "web-01 part_of Northwind service". */
export const CI_RELATION_KINDS = ['runs_on', 'depends_on', 'connects_to', 'part_of'] as const;
export type CiRelationKind = (typeof CI_RELATION_KINDS)[number];

export interface ICmdbRelation extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  fromCiId: mongoose.Types.ObjectId;
  toCiId: mongoose.Types.ObjectId;
  kind: CiRelationKind;
  note?: string;
  createdBy?: mongoose.Types.ObjectId;
  createdAt: Date;
}

const relationSchema = new Schema<ICmdbRelation>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
    fromCiId: { type: Schema.Types.ObjectId, ref: 'CmdbCi', required: true },
    toCiId: { type: Schema.Types.ObjectId, ref: 'CmdbCi', required: true },
    kind: { type: String, enum: CI_RELATION_KINDS, required: true },
    note: { type: String, trim: true, maxlength: 300 },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);
relationSchema.index({ taskflowOrganizationId: 1, fromCiId: 1, toCiId: 1, kind: 1 }, { unique: true });
relationSchema.index({ taskflowOrganizationId: 1, toCiId: 1 });

export const CmdbRelation = mongoose.model<ICmdbRelation>('CmdbRelation', relationSchema);

/** What happened to a CI and who did it: edits, relations, and later tickets, alerts and changes. */
export interface ICmdbCiEvent extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  ciId: mongoose.Types.ObjectId;
  kind: string;
  summary: string;
  changes?: Array<{ field: string; from?: unknown; to?: unknown }>;
  refType?: string;
  refId?: mongoose.Types.ObjectId;
  actorId?: mongoose.Types.ObjectId;
  at: Date;
}

const ciEventSchema = new Schema<ICmdbCiEvent>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
    ciId: { type: Schema.Types.ObjectId, ref: 'CmdbCi', required: true },
    kind: { type: String, required: true },
    summary: { type: String, required: true },
    changes: { type: [{ _id: false, field: String, from: Schema.Types.Mixed, to: Schema.Types.Mixed }], default: undefined },
    refType: { type: String },
    refId: { type: Schema.Types.ObjectId },
    actorId: { type: Schema.Types.ObjectId, ref: 'User' },
    at: { type: Date, default: Date.now },
  },
  { versionKey: false }
);
ciEventSchema.index({ taskflowOrganizationId: 1, ciId: 1, at: -1 });

export const CmdbCiEvent = mongoose.model<ICmdbCiEvent>('CmdbCiEvent', ciEventSchema);
