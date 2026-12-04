import mongoose, { Schema } from 'mongoose';

export type PunchSource = 'self' | 'device' | 'hr';

/**
 * One clock-in or clock-out (AUT-58): from Me, a biometric device / CSV import, or added by HR. `day` is the HR day
 * it counts for (an overnight shift's early-morning punch counts for the day the shift started). Punches are never
 * deleted: a wrong one is voided with a reason, and a moved one keeps its earlier times in `corrections`.
 */
export interface IHrmsPunch {
  _id: mongoose.Types.ObjectId;
  taskflowOrganizationId: mongoose.Types.ObjectId;
  employeeId: mongoose.Types.ObjectId;
  at: Date;
  /** HR day at UTC midnight. */
  day: Date;
  kind: 'in' | 'out' | 'auto';
  source: PunchSource;
  location?: { lat: number; lng: number; accuracy?: number } | null;
  importId?: mongoose.Types.ObjectId | null;
  /** Why HR added it. */
  reason?: string;
  corrections: Array<{ at: Date; kind: string; changedAt: Date; changedBy: mongoose.Types.ObjectId; reason: string }>;
  voidedAt?: Date | null;
  voidedBy?: mongoose.Types.ObjectId | null;
  voidReason?: string;
  createdBy?: mongoose.Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IHrmsPunch>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'HrmsEmployee', required: true },
    at: { type: Date, required: true },
    day: { type: Date, required: true },
    kind: { type: String, enum: ['in', 'out', 'auto'], default: 'auto' },
    source: { type: String, enum: ['self', 'device', 'hr'], required: true },
    location: { type: new Schema({ lat: Number, lng: Number, accuracy: Number }, { _id: false }), default: null },
    importId: { type: Schema.Types.ObjectId, ref: 'HrmsPunchImport', default: null },
    reason: { type: String },
    corrections: {
      type: [new Schema({ at: Date, kind: String, changedAt: Date, changedBy: { type: Schema.Types.ObjectId, ref: 'User' }, reason: String }, { _id: false })],
      default: [],
    },
    voidedAt: { type: Date, default: null },
    voidedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    voidReason: { type: String },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);
// One punch per person per instant: importing the same file again adds nothing (voided ones included).
schema.index({ employeeId: 1, at: 1 }, { unique: true });
schema.index({ taskflowOrganizationId: 1, employeeId: 1, day: 1 });

export const HrmsPunch = mongoose.model<IHrmsPunch>('HrmsPunch', schema);

/** A biometric / CSV punch import, kept for the record (who, when, what it added). */
const importSchema = new Schema(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    fileName: { type: String, default: '' },
    fileHash: { type: String, required: true },
    rows: { type: Number, default: 0 },
    created: { type: Number, default: 0 },
    duplicates: { type: Number, default: 0 },
    unmatched: { type: Number, default: 0 },
    invalid: { type: Number, default: 0 },
    importedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true }
);
export const HrmsPunchImport = mongoose.model('HrmsPunchImport', importSchema);
