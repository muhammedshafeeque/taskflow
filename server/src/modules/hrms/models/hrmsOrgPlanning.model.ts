import mongoose, { Schema } from 'mongoose';
import { baseCurrencyDefault } from '../../core/baseCurrency';

/** AUT-188: positions a department may fill in a quarter, with the budget for them. */
const headcountPlanSchema = new Schema(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    department: { type: String, required: true, trim: true },
    /** "YYYY-Qn" */
    quarter: { type: String, required: true, match: /^\d{4}-Q[1-4]$/ },
    approvedPositions: { type: Number, required: true, min: 0 },
    /** Annual pay budget for the department's positions. */
    budget: { type: Number, min: 0 },
    currency: { type: String, required: true },
    notes: { type: String, maxlength: 1000 },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);
headcountPlanSchema.index({ taskflowOrganizationId: 1, department: 1, quarter: 1 }, { unique: true });
headcountPlanSchema.plugin(baseCurrencyDefault);
export const HrmsHeadcountPlan = mongoose.model('HrmsHeadcountPlan', headcountPlanSchema);

/**
 * AUT-188: one month's people numbers, kept so trends don't change when records are edited later. The current month
 * is worked out again on every read; past months are kept as first taken.
 */
const departmentRow = new Schema(
  { department: String, headcount: Number, joiners: Number, leavers: Number, monthlyCost: Number, currency: String },
  { _id: false }
);
const peopleSnapshotSchema = new Schema(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    /** "YYYY-MM" */
    month: { type: String, required: true },
    headcount: Number,
    joiners: Number,
    leavers: Number,
    voluntaryLeavers: Number,
    involuntaryLeavers: Number,
    leaverReasons: { type: [new Schema({ reason: String, count: Number }, { _id: false })], default: [] },
    tenureBands: { type: new Schema({ under1: Number, from1to3: Number, from3to5: Number, over5: Number }, { _id: false }) },
    avgTimeToHireDays: { type: Number, default: null },
    spanOfControl: { type: new Schema({ managers: Number, average: Number, max: Number }, { _id: false }) },
    byDepartment: { type: [departmentRow], default: [] },
    /** Counts per diversity field and value. Shown only for groups at or above the workspace's minimum size. */
    diversity: { type: Schema.Types.Mixed, default: undefined },
    final: { type: Boolean, default: false },
  },
  { timestamps: true }
);
peopleSnapshotSchema.index({ taskflowOrganizationId: 1, month: 1 }, { unique: true });
export const HrmsPeopleSnapshot = mongoose.model('HrmsPeopleSnapshot', peopleSnapshotSchema);
