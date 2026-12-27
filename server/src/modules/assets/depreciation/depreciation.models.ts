import mongoose, { Schema } from 'mongoose';
import { DEPRECIATION_METHODS, type DepreciationMethod } from './depreciationMath';

/** Fixed-asset accounting (AUT-212): asset classes and monthly depreciation runs. */
type Oid = mongoose.Types.ObjectId;
const orgRef = { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true } as const;
const acct = { type: Schema.Types.ObjectId, ref: 'LedgerAccount' } as const;

export interface IAssetClass {
  _id: Oid;
  taskflowOrganizationId: Oid;
  name: string;
  /** Asset categories this class is the default for (laptop, server…). */
  categories: string[];
  method: DepreciationMethod;
  usefulLifeMonths: number;
  salvagePercent: number;
  decliningRatePercent?: number | null;
  assetAccountId?: Oid;
  accumulatedAccountId?: Oid;
  expenseAccountId?: Oid;
  gainLossAccountId?: Oid;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const classSchema = new Schema<IAssetClass>(
  {
    taskflowOrganizationId: orgRef,
    name: { type: String, required: true, trim: true, maxlength: 100 },
    categories: { type: [String], default: [] },
    method: { type: String, enum: DEPRECIATION_METHODS, default: 'straight_line' },
    usefulLifeMonths: { type: Number, required: true, min: 1, max: 1200 },
    salvagePercent: { type: Number, default: 0, min: 0, max: 100 },
    decliningRatePercent: { type: Number, default: null },
    assetAccountId: acct,
    accumulatedAccountId: acct,
    expenseAccountId: acct,
    gainLossAccountId: acct,
    active: { type: Boolean, default: true },
  },
  { timestamps: true }
);
classSchema.index({ taskflowOrganizationId: 1, name: 1 }, { unique: true });
export const AssetClass = mongoose.model<IAssetClass>('AssetClass', classSchema);

export const RUN_STATUSES = ['draft', 'approved', 'posting', 'posted'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export interface IDepreciationLine {
  assetId: Oid;
  assetTag: string;
  name: string;
  classId: Oid;
  currency: string;
  months: number;
  amount: number;
  accumulatedBefore: number;
  accumulatedAfter: number;
  bookValueAfter: number;
}

export interface IDepreciationRun {
  _id: Oid;
  taskflowOrganizationId: Oid;
  /** YYYY-MM. */
  period: string;
  status: RunStatus;
  lines: IDepreciationLine[];
  /** Per class and currency: what is posted as one journal. */
  totals: Array<{ classId: Oid; className: string; currency: string; amount: number; journalId?: Oid; journalNumber?: string }>;
  createdBy: Oid;
  approvedBy?: Oid;
  approvedAt?: Date;
  postedBy?: Oid;
  postedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const runSchema = new Schema<IDepreciationRun>(
  {
    taskflowOrganizationId: orgRef,
    period: { type: String, required: true },
    status: { type: String, enum: RUN_STATUSES, default: 'draft', index: true },
    lines: {
      type: [
        {
          _id: false,
          assetId: { type: Schema.Types.ObjectId, ref: 'Asset' },
          assetTag: String,
          name: String,
          classId: { type: Schema.Types.ObjectId, ref: 'AssetClass' },
          currency: String,
          months: Number,
          amount: Number,
          accumulatedBefore: Number,
          accumulatedAfter: Number,
          bookValueAfter: Number,
        },
      ],
      default: [],
    },
    totals: {
      type: [{ _id: false, classId: { type: Schema.Types.ObjectId, ref: 'AssetClass' }, className: String, currency: String, amount: Number, journalId: { type: Schema.Types.ObjectId, ref: 'JournalEntry' }, journalNumber: String }],
      default: [],
    },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    approvedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    approvedAt: { type: Date },
    postedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    postedAt: { type: Date },
  },
  { timestamps: true }
);
// One run per month.
runSchema.index({ taskflowOrganizationId: 1, period: 1 }, { unique: true });
export const DepreciationRun = mongoose.model<IDepreciationRun>('DepreciationRun', runSchema);
