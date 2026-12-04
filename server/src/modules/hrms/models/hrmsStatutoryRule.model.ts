import mongoose, { Schema } from 'mongoose';

/**
 * A statutory deduction or contribution (AUT-59), set up by HR rather than built in for one country: provident
 * fund, state insurance, professional tax, income tax withholding, pension schemes and so on.
 *
 * - basis: which earnings it is worked out on (Basic, salary components, gross pay, or named components).
 * - calc: a percentage of that wage, a fixed amount, a slab (the band the wage falls in gives the amounts), or
 *   progressive annual bands (income tax style: the yearly wage taxed band by band, a twelfth each month).
 * - wageCap caps the wage it is worked out on; applyUpTo makes it apply only while the wage is at or under a limit.
 * - locations limit it to employees at those locations (states, offices); empty = everyone.
 */
export type StatutoryBasis = 'basic' | 'salary' | 'gross' | 'components';
export type StatutoryCalc = 'percent' | 'fixed' | 'slab' | 'progressive';
export type StatutoryRounding = 'nearest' | 'up' | 'down' | 'none';

export interface StatutorySlab {
  /** Wage from (inclusive) and to (inclusive); to null = no upper limit. */
  from: number;
  to?: number | null;
  /** Slab: fixed amounts or percentages of the wage. Progressive: `employeeRate` is the band's rate. */
  employeeAmount?: number;
  employerAmount?: number;
  employeeRate?: number;
  employerRate?: number;
}

export interface IHrmsStatutoryRule {
  _id: mongoose.Types.ObjectId;
  taskflowOrganizationId: mongoose.Types.ObjectId;
  /** Short code for reports and payslips, e.g. PF, ESI, PT, TDS. */
  code: string;
  name: string;
  active: boolean;
  basis: StatutoryBasis;
  /** basis = components: earning component names to add up. */
  components: string[];
  calc: StatutoryCalc;
  employeeRate: number;
  employerRate: number;
  employeeAmount: number;
  employerAmount: number;
  slabs: StatutorySlab[];
  wageCap?: number | null;
  applyUpTo?: number | null;
  locations: string[];
  /** Employees it does not apply to (opted out, exempt). */
  exemptEmployeeIds: mongoose.Types.ObjectId[];
  rounding: StatutoryRounding;
  /** Only for employees paid in this currency; empty = any. */
  currency?: string;
  /** Liability account the contributions are owed to; default is the statutory payable posting account. */
  payableAccountId?: mongoose.Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

const slabSchema = new Schema<StatutorySlab>(
  {
    from: { type: Number, required: true, min: 0 },
    to: { type: Number, default: null },
    employeeAmount: { type: Number, default: 0, min: 0 },
    employerAmount: { type: Number, default: 0, min: 0 },
    employeeRate: { type: Number, default: 0, min: 0 },
    employerRate: { type: Number, default: 0, min: 0 },
  },
  { _id: false }
);

const schema = new Schema<IHrmsStatutoryRule>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    code: { type: String, required: true, trim: true, uppercase: true },
    name: { type: String, required: true, trim: true },
    active: { type: Boolean, default: true },
    basis: { type: String, enum: ['basic', 'salary', 'gross', 'components'], default: 'basic' },
    components: { type: [String], default: [] },
    calc: { type: String, enum: ['percent', 'fixed', 'slab', 'progressive'], default: 'percent' },
    employeeRate: { type: Number, default: 0, min: 0 },
    employerRate: { type: Number, default: 0, min: 0 },
    employeeAmount: { type: Number, default: 0, min: 0 },
    employerAmount: { type: Number, default: 0, min: 0 },
    slabs: { type: [slabSchema], default: [] },
    wageCap: { type: Number, default: null },
    applyUpTo: { type: Number, default: null },
    locations: { type: [String], default: [] },
    exemptEmployeeIds: { type: [{ type: Schema.Types.ObjectId, ref: 'HrmsEmployee' }], default: [] },
    rounding: { type: String, enum: ['nearest', 'up', 'down', 'none'], default: 'nearest' },
    currency: { type: String, default: '' },
    payableAccountId: { type: Schema.Types.ObjectId, ref: 'LedgerAccount', default: null },
  },
  { timestamps: true }
);
schema.index({ taskflowOrganizationId: 1, code: 1 }, { unique: true });

export const HrmsStatutoryRule = mongoose.model<IHrmsStatutoryRule>('HrmsStatutoryRule', schema);
