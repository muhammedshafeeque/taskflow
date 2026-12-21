import mongoose, { Schema } from 'mongoose';
import { GUARD_AREAS, GUARD_LEVELS, type GuardArea, type GuardEvidence, type GuardLevel } from './guard.registry';

const org = { type: Schema.Types.ObjectId, ref: 'Organization', required: true } as const;

export interface IGuardSettings {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  lookbackDays: number;
  /** null = the built-in list. */
  moneyPermissions: string[] | null;
  /** Who new alerts are given to, when they may see them. */
  financeOwnerId?: mongoose.Types.ObjectId | null;
  accessOwnerId?: mongoose.Types.ObjectId | null;
  /** Only what the workspace changed, by detector key. */
  detectors: Record<string, { enabled?: boolean; level?: GuardLevel; params?: Record<string, number> }>;
  lastRun?: { at: Date; failed: string[] } | null;
}
const settingsSchema = new Schema<IGuardSettings>(
  {
    taskflowOrganizationId: { ...org, unique: true },
    lookbackDays: { type: Number, default: 90, min: 7, max: 365 },
    moneyPermissions: { type: [String], default: null },
    financeOwnerId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    accessOwnerId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    detectors: { type: Schema.Types.Mixed, default: {} },
    lastRun: { type: new Schema({ at: Date, failed: [String] }, { _id: false }), default: null },
  },
  { timestamps: true, minimize: false }
);
export const GuardSettings = mongoose.model<IGuardSettings>('GuardSettings', settingsSchema);

/** open: to be looked at. fine: looks fine, with a note. case: being looked into. closed: the case is finished. */
export const GUARD_STATUSES = ['open', 'fine', 'case', 'closed'] as const;
export type GuardStatus = (typeof GUARD_STATUSES)[number];
export const GUARD_OUTCOMES = ['confirmed', 'no_issue'] as const;
export type GuardOutcome = (typeof GUARD_OUTCOMES)[number];

export interface IGuardAlert {
  _id: mongoose.Types.ObjectId;
  taskflowOrganizationId: mongoose.Types.ObjectId;
  detector: string;
  area: GuardArea;
  key: string;
  level: GuardLevel;
  summary: string;
  /** Everyone involved: never shown to them. */
  people: mongoose.Types.ObjectId[];
  employeeId?: mongoose.Types.ObjectId | null;
  evidence: GuardEvidence[];
  auditIds: mongoose.Types.ObjectId[];
  status: GuardStatus;
  ownerId?: mongoose.Types.ObjectId | null;
  outcome?: GuardOutcome | null;
  history: Array<{ at: Date; by?: mongoose.Types.ObjectId | null; action: 'found' | 'fine' | 'case' | 'closed' | 'reopened' | 'owner' | 'note'; note?: string }>;
  lastSeenAt: Date;
  createdAt: Date;
  updatedAt: Date;
}
const alertSchema = new Schema<IGuardAlert>(
  {
    taskflowOrganizationId: org,
    detector: { type: String, required: true },
    area: { type: String, enum: GUARD_AREAS, required: true },
    key: { type: String, required: true },
    level: { type: String, enum: GUARD_LEVELS, required: true },
    summary: { type: String, required: true },
    people: { type: [{ type: Schema.Types.ObjectId, ref: 'User' }], default: [] },
    employeeId: { type: Schema.Types.ObjectId, ref: 'HrmsEmployee', default: null },
    evidence: { type: [new Schema({ ref: String, text: String, link: String, at: Date }, { _id: false })], default: [] },
    auditIds: { type: [{ type: Schema.Types.ObjectId, ref: 'AuditLog' }], default: [] },
    status: { type: String, enum: GUARD_STATUSES, default: 'open' },
    ownerId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    outcome: { type: String, enum: [...GUARD_OUTCOMES, null], default: null },
    history: { type: [new Schema({ at: Date, by: { type: Schema.Types.ObjectId, ref: 'User' }, action: String, note: String }, { _id: false })], default: [] },
    lastSeenAt: { type: Date, required: true },
  },
  { timestamps: true }
);
alertSchema.index({ taskflowOrganizationId: 1, detector: 1, key: 1 }, { unique: true });
alertSchema.index({ taskflowOrganizationId: 1, status: 1, createdAt: -1 });
export const GuardAlert = mongoose.model<IGuardAlert>('GuardAlert', alertSchema);
