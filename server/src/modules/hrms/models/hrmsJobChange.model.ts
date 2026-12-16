import mongoose, { Document, Schema } from 'mongoose';

export const JOB_CHANGE_KINDS = ['promotion', 'transfer', 'conversion', 'salary', 'confirmation', 'change'] as const;
/**
 * pending → scheduled → applied. In between, awaiting_role: HR approved it, but the role it includes waits for
 * someone who may give that role out (AUT-95). Nothing changes until then.
 */
export const JOB_CHANGE_STATUSES = ['pending', 'awaiting_role', 'scheduled', 'applied', 'rejected', 'cancelled', 'failed'] as const;
/** Still to come: one at a time per person. */
export const OPEN_JOB_CHANGES = ['pending', 'awaiting_role', 'scheduled'];
/** What a job change may set on the employee. `status` only through a probation confirmation (AUT-61). */
export const JOB_FIELDS = ['designation', 'department', 'level', 'employmentType', 'managerId', 'annualCtc', 'currency', 'status'] as const;
export type JobField = (typeof JOB_FIELDS)[number];
export type JobState = Partial<Record<JobField, unknown>> & { roleId?: string | null; seniority?: string | null };

/**
 * One promotion, transfer, intern conversion, pay change or probation confirmation: what it changes, when, who asked and who approved.
 * Applied ones are the employee's job and salary history (`from` → `to`).
 */
export interface IHrmsJobChange extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  employeeId: mongoose.Types.ObjectId;
  kind: (typeof JOB_CHANGE_KINDS)[number];
  /** Only the fields that change. `roleId` is the person's platform role. */
  to: JobState;
  /** The same fields as they were, recorded when applied. */
  from?: JobState;
  /** Move the person's project designations to what their new job suggests. */
  updateProjectDesignations: boolean;
  projectChanges: Array<{ projectId: mongoose.Types.ObjectId; projectName?: string; from?: string; to: string }>;
  /** Calendar day (UTC midnight) it takes effect. */
  effectiveDate: Date;
  status: (typeof JOB_CHANGE_STATUSES)[number];
  reason?: string;
  requestedBy: mongoose.Types.ObjectId;
  decidedBy?: mongoose.Types.ObjectId;
  decidedAt?: Date;
  decisionNote?: string;
  /** Who approved the role part; the same person as decidedBy when they could. */
  roleDecidedBy?: mongoose.Types.ObjectId;
  roleDecidedAt?: Date;
  appliedAt?: Date;
  error?: string;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IHrmsJobChange>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'HrmsEmployee', required: true, index: true },
    kind: { type: String, enum: JOB_CHANGE_KINDS, default: 'change' },
    to: { type: Schema.Types.Mixed, default: {} },
    from: { type: Schema.Types.Mixed },
    updateProjectDesignations: { type: Boolean, default: true },
    projectChanges: {
      type: [{ projectId: { type: Schema.Types.ObjectId, ref: 'Project' }, projectName: String, from: String, to: String, _id: false }],
      default: [],
    },
    effectiveDate: { type: Date, required: true },
    status: { type: String, enum: JOB_CHANGE_STATUSES, default: 'pending', index: true },
    reason: { type: String },
    requestedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    decidedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    decidedAt: { type: Date },
    decisionNote: { type: String },
    roleDecidedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    roleDecidedAt: { type: Date },
    appliedAt: { type: Date },
    error: { type: String },
  },
  { timestamps: true, minimize: false }
);
schema.index({ status: 1, effectiveDate: 1 });

export const HrmsJobChange = mongoose.model<IHrmsJobChange>('HrmsJobChange', schema);
