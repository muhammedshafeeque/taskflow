import mongoose, { Schema } from 'mongoose';
import type { Where } from '../ai/ask/ask.rows';

type Oid = mongoose.Types.ObjectId;
const DAY = 86_400_000;
const orgRef = { type: Schema.Types.ObjectId, ref: 'Organization', required: true } as const;

export type Condition = Where;
export type ActionInput = { id: string; type: string; params: Record<string, unknown> };
/** Values of the record an event is about, by field key. People are { _id, name }. */
export type Facts = Record<string, unknown>;

export interface IAutomation {
  _id: Oid;
  taskflowOrganizationId: Oid;
  name: string;
  description?: string;
  enabled: boolean;
  event: string;
  match: 'all' | 'any';
  conditions: Condition[];
  actions: ActionInput[];
  /** The service account it acts as. */
  identityId?: Oid | null;
  oncePerRecord: boolean;
  createdBy: Oid;
  updatedBy?: Oid;
  lastRunAt?: Date;
  lastStatus?: string;
  failStreak: number;
  /** Why it was turned off by itself. */
  offReason?: string;
  createdAt: Date;
  updatedAt: Date;
}

const conditionSchema = new Schema<Condition>({ field: { type: String, required: true }, op: { type: String, required: true }, value: Schema.Types.Mixed }, { _id: false });
const actionSchema = new Schema<ActionInput>({ id: { type: String, required: true }, type: { type: String, required: true }, params: { type: Schema.Types.Mixed, default: {} } }, { _id: false, minimize: false });

const automationSchema = new Schema<IAutomation>(
  {
    taskflowOrganizationId: orgRef,
    name: { type: String, required: true, trim: true, maxlength: 120 },
    description: { type: String, maxlength: 1000 },
    enabled: { type: Boolean, default: false },
    event: { type: String, required: true },
    match: { type: String, enum: ['all', 'any'], default: 'all' },
    conditions: { type: [conditionSchema], default: [] },
    actions: { type: [actionSchema], default: [] },
    identityId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    oncePerRecord: { type: Boolean, default: false },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    lastRunAt: Date,
    lastStatus: String,
    failStreak: { type: Number, default: 0 },
    offReason: String,
  },
  { timestamps: true }
);
automationSchema.index({ taskflowOrganizationId: 1, event: 1, enabled: 1 });
export const Automation = mongoose.model<IAutomation>('Automation', automationSchema);

/** Events that happened, kept a month so an automation can be tried against them. */
const eventSchema = new Schema(
  {
    taskflowOrganizationId: orgRef,
    event: { type: String, required: true },
    title: String,
    facts: { type: Schema.Types.Mixed, default: {} },
    at: { type: Date, default: Date.now, expires: (30 * DAY) / 1000 },
  },
  { versionKey: false }
);
eventSchema.index({ taskflowOrganizationId: 1, event: 1, at: -1 });
export const AutomationEvent = mongoose.model('AutomationEvent', eventSchema);

export type StepStatus = 'pending' | 'running' | 'waiting' | 'done' | 'failed' | 'skipped';
export type RunStatus = 'queued' | 'running' | 'waiting' | 'done' | 'failed' | 'skipped';
export interface RunStep {
  id: string;
  type: string;
  label: string;
  params: Record<string, unknown>;
  status: StepStatus;
  message?: string;
  link?: string;
  attempts: number;
  firstTriedAt?: Date;
}
export interface IAutomationRun {
  _id: Oid;
  taskflowOrganizationId: Oid;
  automationId: Oid;
  name: string;
  event: string;
  title: string;
  link?: string;
  facts: Facts;
  checks: Array<{ text: string; ok: boolean; actual: string }>;
  steps: RunStep[];
  status: RunStatus;
  reason?: string;
  /** Automations that led to this one, oldest first, itself included. */
  chain: string[];
  nextAt?: Date | null;
  lockedUntil?: Date | null;
  /** The answer to its approval step, until the run takes it up. Kept apart from the steps, which a run in progress rewrites. */
  decision?: { go: boolean; message: string };
  finishedAt?: Date;
  expiresAt: Date;
  createdAt: Date;
}
const runSchema = new Schema<IAutomationRun>(
  {
    taskflowOrganizationId: orgRef,
    automationId: { type: Schema.Types.ObjectId, ref: 'Automation', required: true },
    name: String,
    event: { type: String, required: true },
    title: String,
    link: String,
    facts: { type: Schema.Types.Mixed, default: {} },
    checks: { type: [new Schema({ text: String, ok: Boolean, actual: String }, { _id: false })], default: [] },
    steps: {
      type: [
        new Schema(
          { id: String, type: { type: String }, label: String, params: Schema.Types.Mixed, status: { type: String, default: 'pending' }, message: String, link: String, attempts: { type: Number, default: 0 }, firstTriedAt: Date },
          { _id: false, minimize: false }
        ),
      ],
      default: [],
    },
    status: { type: String, required: true },
    reason: String,
    chain: { type: [String], default: [] },
    nextAt: { type: Date, default: null },
    lockedUntil: { type: Date, default: null },
    decision: { type: new Schema({ go: Boolean, message: String }, { _id: false }), default: undefined },
    finishedAt: Date,
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);
runSchema.index({ taskflowOrganizationId: 1, automationId: 1, createdAt: -1 });
runSchema.index({ status: 1, nextAt: 1 });
runSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const AutomationRun = mongoose.model<IAutomationRun>('AutomationRun', runSchema);

/** "Once per record": written when a run starts. Not expired, so an old record never sets it off again. */
const claimSchema = new Schema({ automationId: { type: Schema.Types.ObjectId, required: true }, key: { type: String, required: true } }, { versionKey: false });
claimSchema.index({ automationId: 1, key: 1 }, { unique: true });
export const AutomationClaim = mongoose.model('AutomationClaim', claimSchema);

/** Runs started per hour: one row for the workspace, one per automation. */
const usageSchema = new Schema({ _id: String, runs: { type: Number, default: 0 }, held: { type: Number, default: 0 }, at: { type: Date, default: Date.now, expires: (7 * DAY) / 1000 } }, { versionKey: false });
export const AutomationUsage = mongoose.model<{ _id: string; runs: number; held: number; at: Date }>('AutomationUsage', usageSchema);

const settingsSchema = new Schema(
  {
    taskflowOrganizationId: { ...orgRef, unique: true },
    maxRunsPerHour: { type: Number, default: 300, min: 1, max: 10_000 },
    maxRunsPerAutomationPerHour: { type: Number, default: 60, min: 1, max: 10_000 },
  },
  { timestamps: true }
);
export const AutomationSettings = mongoose.model('AutomationSettings', settingsSchema);
