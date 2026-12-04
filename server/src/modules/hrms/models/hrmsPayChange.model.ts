import mongoose, { Schema } from 'mongoose';

export const PAY_CHANGE_SOURCES = ['create', 'hire', 'offer', 'edit', 'job_change'] as const;
export type PayChangeSource = (typeof PAY_CHANGE_SOURCES)[number];

type Pair<T> = { from: T | null; to: T | null };

/**
 * One change to what someone is paid (AUT-62): annual CTC, hourly cost rate and the pay currency, old and new, from
 * which day, made how (added, hired, from an accepted offer, edited, job change), by whom and why. This is the salary
 * history; it is shown only to people who may see pay.
 */
export interface IHrmsPayChange {
  _id: mongoose.Types.ObjectId;
  taskflowOrganizationId: mongoose.Types.ObjectId;
  employeeId: mongoose.Types.ObjectId;
  /** Calendar day (UTC midnight) the new pay applies from. */
  effectiveDate: Date;
  annualCtc?: Pair<number>;
  hourlyCostRate?: Pair<number>;
  currency?: Pair<string>;
  /** The currency the amounts are in after the change. */
  currencyAfter: string;
  source: PayChangeSource;
  /** The offer or job change it came from. */
  sourceId?: mongoose.Types.ObjectId | null;
  reason?: string;
  by?: mongoose.Types.ObjectId | null;
  createdAt: Date;
}

const pair = (type: typeof Number | typeof String) => new Schema({ from: { type, default: null }, to: { type, default: null } }, { _id: false });

const schema = new Schema<IHrmsPayChange>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'HrmsEmployee', required: true, index: true },
    effectiveDate: { type: Date, required: true },
    annualCtc: { type: pair(Number), default: undefined },
    hourlyCostRate: { type: pair(Number), default: undefined },
    currency: { type: pair(String), default: undefined },
    currencyAfter: { type: String, required: true },
    source: { type: String, enum: PAY_CHANGE_SOURCES, required: true },
    sourceId: { type: Schema.Types.ObjectId, default: null },
    reason: { type: String },
    by: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);
schema.index({ employeeId: 1, effectiveDate: 1, createdAt: 1 });

export const HrmsPayChange = mongoose.model<IHrmsPayChange>('HrmsPayChange', schema);
