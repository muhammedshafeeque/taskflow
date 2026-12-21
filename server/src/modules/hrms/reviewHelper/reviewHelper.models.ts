/**
 * Review helper (AUT-119): the evidence pack a reviewer was shown for one review, kept so the person reviewed can see
 * exactly what it was, and who saw it when.
 */
import mongoose, { Schema } from 'mongoose';

export interface IReviewEvidence {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  reviewId: mongoose.Types.ObjectId;
  employeeId: mongoose.Types.ObjectId;
  pack: Record<string, unknown>;
  builtAt: Date;
  shownTo: Array<{ userId: mongoose.Types.ObjectId; at: Date }>;
  /** Drafts written by AI from this pack. */
  drafts: Array<{ at: Date; by: mongoose.Types.ObjectId; aiActivityId: mongoose.Types.ObjectId | null }>;
}

const schema = new Schema<IReviewEvidence>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    reviewId: { type: Schema.Types.ObjectId, ref: 'HrmsReview', required: true, unique: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'HrmsEmployee', required: true },
    pack: { type: Schema.Types.Mixed, required: true },
    builtAt: { type: Date, required: true },
    shownTo: { type: [new Schema({ userId: Schema.Types.ObjectId, at: Date }, { _id: false })], default: [] },
    drafts: { type: [new Schema({ at: Date, by: Schema.Types.ObjectId, aiActivityId: Schema.Types.ObjectId }, { _id: false })], default: [] },
  },
  { timestamps: true }
);

export const HrmsReviewEvidence = mongoose.model<IReviewEvidence>('HrmsReviewEvidence', schema);
