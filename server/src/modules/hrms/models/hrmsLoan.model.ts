import mongoose, { Schema } from 'mongoose';

/**
 * pending: waiting for approval · approved: waiting to be paid out · active: paid out, being recovered by payroll
 * closed: fully recovered (or settled on exit) · rejected / cancelled: never paid.
 */
export type LoanStatus = 'pending' | 'approved' | 'rejected' | 'cancelled' | 'active' | 'closed';

/**
 * A salary advance or an employee loan (AUT-187). Asked for in Me (or by HR for someone), approved by someone who is
 * neither the person nor whoever asked, paid out and posted to the ledger as an employee receivable, then taken back
 * by each draft payroll as a deduction line linked to the loan. The balance goes down when the run is finalized.
 */
export interface IHrmsLoan {
  _id: mongoose.Types.ObjectId;
  taskflowOrganizationId: mongoose.Types.ObjectId;
  employeeId: mongoose.Types.ObjectId;
  number: string;
  kind: 'advance' | 'loan';
  amount: number;
  currency: string;
  reason: string;
  /** Instalments asked for, then the ones agreed at approval. */
  instalments: number;
  /** Yearly simple interest in percent, fixed at approval. */
  interestRate: number;
  interest: number;
  /** Amount plus interest. */
  totalRepayable: number;
  instalmentAmount: number;
  /** What is still to be recovered. */
  balance: number;
  status: LoanStatus;
  requestedBy: mongoose.Types.ObjectId;
  decidedBy?: mongoose.Types.ObjectId;
  decidedAt?: Date;
  decisionNote?: string;
  payout?: { method: 'bank_transfer' | 'cash' | 'cheque' | 'other'; reference?: string; paidOn: Date; recordedBy: mongoose.Types.ObjectId; recordedAt: Date } | null;
  /** "YYYY-MM": the first payroll month that recovers it. */
  startPeriod?: string;
  recoveryPaused: boolean;
  /** One line per payroll run (held while the run is a draft) and the final settlement on exit. */
  recoveries: Array<{ payrollRunId?: mongoose.Types.ObjectId | null; settlementId?: mongoose.Types.ObjectId | null; period: string; amount: number; interest: number; status: 'held' | 'recovered'; at: Date }>;
  /** Pauses, new schedules and other changes HR made, with the reason. */
  changes: Array<{ at: Date; by: mongoose.Types.ObjectId; what: string; reason: string }>;
  closedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IHrmsLoan>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'HrmsEmployee', required: true, index: true },
    number: { type: String, required: true },
    kind: { type: String, enum: ['advance', 'loan'], required: true },
    amount: { type: Number, required: true, min: 0.01 },
    currency: { type: String, required: true },
    reason: { type: String, required: true },
    instalments: { type: Number, required: true, min: 1 },
    interestRate: { type: Number, default: 0, min: 0 },
    interest: { type: Number, default: 0, min: 0 },
    totalRepayable: { type: Number, required: true },
    instalmentAmount: { type: Number, required: true },
    balance: { type: Number, required: true },
    status: { type: String, enum: ['pending', 'approved', 'rejected', 'cancelled', 'active', 'closed'], default: 'pending', index: true },
    requestedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    decidedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    decidedAt: Date,
    decisionNote: String,
    payout: {
      type: new Schema(
        {
          method: { type: String, enum: ['bank_transfer', 'cash', 'cheque', 'other'], required: true },
          reference: String,
          paidOn: { type: Date, required: true },
          recordedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
          recordedAt: { type: Date, required: true },
        },
        { _id: false }
      ),
      default: null,
    },
    startPeriod: String,
    recoveryPaused: { type: Boolean, default: false },
    recoveries: {
      type: [
        new Schema(
          {
            payrollRunId: { type: Schema.Types.ObjectId, ref: 'HrmsPayrollRun', default: null },
            settlementId: { type: Schema.Types.ObjectId, ref: 'HrmsSettlement', default: null },
            period: { type: String, required: true },
            amount: { type: Number, required: true },
            interest: { type: Number, default: 0 },
            status: { type: String, enum: ['held', 'recovered'], required: true },
            at: { type: Date, required: true },
          },
          { _id: false }
        ),
      ],
      default: [],
    },
    changes: {
      type: [new Schema({ at: { type: Date, required: true }, by: { type: Schema.Types.ObjectId, ref: 'User' }, what: { type: String, required: true }, reason: { type: String, required: true } }, { _id: false })],
      default: [],
    },
    closedAt: Date,
  },
  { timestamps: true }
);
schema.index({ taskflowOrganizationId: 1, number: 1 }, { unique: true });
schema.index({ 'recoveries.payrollRunId': 1 });

export const HrmsLoan = mongoose.model<IHrmsLoan>('HrmsLoan', schema);
