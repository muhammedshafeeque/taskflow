import mongoose, { Schema, Document } from 'mongoose';
import { assertIssueProjectWritable } from '../projects/projectArchiveGuard';

export interface IWorkLog extends Document {
  issue: mongoose.Types.ObjectId;
  author: mongoose.Types.ObjectId;
  minutesSpent: number;
  date: Date;
  description?: string;
  laneId?: string;
  overrunReason?: string;
  stageEstimateId?: mongoose.Types.ObjectId;
  invoiceId?: mongoose.Types.ObjectId;
  billedAt?: Date;
  /** Counts towards client billing (time-to-invoice). */
  billable: boolean;
  /** Timesheet approval state; approved logs are locked. */
  approvalStatus: 'draft' | 'submitted' | 'approved' | 'rejected';
  /** Set when logged from a timesheet suggestion (AUT-109), so one suggestion is logged only once. */
  draftKey?: string;
  createdAt: Date;
  updatedAt: Date;
}

const workLogSchema = new Schema<IWorkLog>(
  {
    issue: { type: Schema.Types.ObjectId, ref: 'Issue', required: true },
    author: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    minutesSpent: { type: Number, required: true, min: 1 },
    date: { type: Date, required: true },
    description: { type: String, default: '' },
    laneId: { type: String, default: undefined },
    overrunReason: { type: String, default: undefined },
    billable: { type: Boolean, default: true },
    approvalStatus: { type: String, enum: ['draft', 'submitted', 'approved', 'rejected'], default: 'draft', index: true },
    stageEstimateId: { type: Schema.Types.ObjectId, ref: 'StageEstimate', default: undefined },
    invoiceId: { type: Schema.Types.ObjectId, ref: 'BillingInvoice', default: null, index: true },
    billedAt: { type: Date, default: null },
    draftKey: { type: String, default: undefined },
  },
  { timestamps: true }
);

// No time logged in an archived project (AUT-122), from the timesheet, the issue, Claude or anywhere else.
workLogSchema.pre('validate', async function refuseArchivedProject() {
  if (this.isNew && this.issue) await assertIssueProjectWritable(this.issue);
});

workLogSchema.index({ issue: 1 });
workLogSchema.index({ author: 1, date: 1 });
workLogSchema.index({ author: 1, draftKey: 1 }, { unique: true, partialFilterExpression: { draftKey: { $type: 'string' } } });

export const WorkLog = mongoose.model<IWorkLog>('WorkLog', workLogSchema);

