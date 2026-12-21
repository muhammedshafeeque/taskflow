import mongoose, { Schema } from 'mongoose';
import { RECORD_TYPES } from '../links/recordTypes';
import { RINGS, type Ring } from './radar.registry';

const org = { type: Schema.Types.ObjectId, ref: 'Organization', required: true } as const;

export interface IRadarSettings {
  _id: mongoose.Types.ObjectId;
  taskflowOrganizationId: mongoose.Types.ObjectId;
  redScore: number;
  amberScore: number;
  digestEnabled: boolean;
  /** 0 = Sunday. */
  digestWeekday: number;
  /** Only what the workspace changed, by signal key. */
  signals: Record<string, { weight?: number; params?: Record<string, number> }>;
}
const settingsSchema = new Schema<IRadarSettings>(
  {
    taskflowOrganizationId: { ...org, unique: true },
    redScore: { type: Number, default: 50, min: 1, max: 100 },
    amberScore: { type: Number, default: 25, min: 1, max: 100 },
    digestEnabled: { type: Boolean, default: true },
    digestWeekday: { type: Number, default: 1, min: 0, max: 6 },
    signals: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: true, minimize: false }
);
export const RadarSettings = mongoose.model<IRadarSettings>('RadarSettings', settingsSchema);

/**
 * The radar as it was one night. Severities, not scores: a trend is worked out with today's weights and only from the
 * signals the viewer may see, so tuning a weight or a missing permission never looks like a change in risk.
 */
export interface IRadarDay {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  /** YYYY-MM-DD in the company's time zone. */
  day: string;
  /** Signals that were checked that night; one that failed or was off says nothing about the past. */
  signals: string[];
  rows: Array<{ record: string; hits: Array<{ signal: string; severity: number }> }>;
  createdAt: Date;
}
const daySchema = new Schema<IRadarDay>(
  {
    taskflowOrganizationId: org,
    day: { type: String, required: true },
    signals: { type: [String], default: [] },
    rows: { type: [new Schema({ record: String, hits: [new Schema({ signal: String, severity: Number }, { _id: false })] }, { _id: false })], default: [] },
    createdAt: { type: Date, default: Date.now, expires: 400 * 86_400 },
  },
  { versionKey: false }
);
daySchema.index({ taskflowOrganizationId: 1, day: 1 }, { unique: true });
export const RadarDay = mongoose.model<IRadarDay>('RadarDay', daySchema);

/** Someone asked to look into a risk. The risk itself is never copied here: each reader sees what they may see now. */
export interface IRiskFollowUp {
  _id: mongoose.Types.ObjectId;
  taskflowOrganizationId: mongoose.Types.ObjectId;
  ring: Ring;
  recordType: string;
  recordId: string;
  assigneeId: mongoose.Types.ObjectId;
  createdBy: mongoose.Types.ObjectId;
  note?: string;
  dueDate?: Date | null;
  status: 'open' | 'done';
  outcome?: string;
  doneBy?: mongoose.Types.ObjectId | null;
  doneAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}
const followUpSchema = new Schema<IRiskFollowUp>(
  {
    taskflowOrganizationId: org,
    ring: { type: String, enum: RINGS, required: true },
    recordType: { type: String, enum: [...RECORD_TYPES, 'company'], required: true },
    recordId: { type: String, required: true },
    assigneeId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    note: { type: String, trim: true, maxlength: 2000 },
    dueDate: { type: Date, default: null },
    status: { type: String, enum: ['open', 'done'], default: 'open' },
    outcome: { type: String, trim: true, maxlength: 2000 },
    doneBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    doneAt: { type: Date, default: null },
  },
  { timestamps: true }
);
followUpSchema.index({ taskflowOrganizationId: 1, status: 1, ring: 1, recordId: 1 });
export const RiskFollowUp = mongoose.model<IRiskFollowUp>('RiskFollowUp', followUpSchema);
