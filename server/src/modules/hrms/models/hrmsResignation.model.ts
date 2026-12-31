import mongoose, { Schema } from 'mongoose';

/**
 * AUT-181: a resignation from Me. The person submits it; their manager responds (accept, discuss or try to retain);
 * HR accepts it with the agreed last working day and any notice shortfall, which starts the offboarding. It can be
 * withdrawn until HR accepts. An exit interview opens a few days before the last day; only HR sees the answers.
 */
const resignationSchema = new Schema(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'HrmsEmployee', required: true, index: true },
    status: { type: String, enum: ['submitted', 'accepted', 'withdrawn', 'retained'], default: 'submitted', index: true },
    /** With a resignation approval chain on (AUT-325): HR accepts only once the chain has approved. */
    approval: { type: new Schema({ status: { type: String, enum: ['pending', 'approved', 'rejected'] }, note: String, by: { type: Schema.Types.ObjectId, ref: 'User' }, at: Date }, { _id: false }), default: undefined },
    reason: { type: String, required: true },
    comments: { type: String, default: '' },
    submittedAt: { type: Date, required: true },
    requestedLastDay: { type: Date, required: true },
    /** From the employment terms when submitted, and the last day it gives. */
    noticePeriodDays: { type: Number, required: true },
    noticeLastDay: { type: Date, required: true },
    manager: {
      type: new Schema(
        { decision: { type: String, enum: ['accept', 'discuss', 'retain'] }, note: String, by: { type: Schema.Types.ObjectId, ref: 'User' }, at: Date },
        { _id: false }
      ),
      default: null,
    },
    hr: {
      type: new Schema(
        {
          lastWorkingDay: Date,
          shortfallDays: { type: Number, default: 0 },
          shortfallAction: { type: String, enum: ['none', 'recover', 'waive'], default: 'none' },
          shortfallAmount: { type: Number, default: 0 },
          note: String,
          by: { type: Schema.Types.ObjectId, ref: 'User' },
          at: Date,
        },
        { _id: false }
      ),
      default: null,
    },
    withdrawnAt: { type: Date, default: null },
    offboardingChecklistId: { type: Schema.Types.ObjectId, default: null },
    exitInterview: {
      type: new Schema(
        {
          opensOn: Date,
          answers: { type: [new Schema({ question: String, answer: String }, { _id: false })], default: [] },
          submittedAt: Date,
        },
        { _id: false }
      ),
      default: null,
    },
  },
  { timestamps: true }
);
resignationSchema.index({ employeeId: 1, status: 1 });

export const HrmsResignation = mongoose.model('HrmsResignation', resignationSchema);

/** Workspace settings for resignations: notice default, reasons, exit interview questions. */
const exitSettingsSchema = new Schema(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true },
    defaultNoticePeriodDays: { type: Number, default: 30, min: 0, max: 365 },
    /** Notice by employee level (AUT-325), used when the employee has none of their own. */
    noticeByLevel: { type: [new Schema({ level: { type: String, trim: true }, days: { type: Number, min: 0, max: 365 } }, { _id: false })], default: undefined },
    reasons: { type: [String], default: undefined },
    exitInterviewQuestions: { type: [String], default: undefined },
    exitInterviewDaysBefore: { type: Number, default: 5, min: 0, max: 60 },
    /** Full and final settlement rules (AUT-182): leave encashment and gratuity. See settlement.ts for the defaults. */
    settlement: { type: Schema.Types.Mixed, default: undefined },
  },
  { timestamps: true }
);
export const HrmsExitSettings = mongoose.model('HrmsExitSettings', exitSettingsSchema);
