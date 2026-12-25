import mongoose, { Schema } from 'mongoose';

/**
 * One AI review of an agreement version (AUT-144): the key terms it found with their source quotes, how each
 * playbook rule fares, obligations it spotted, and, when compared with an earlier version, what changed. Only
 * suggestions: a person chooses which terms go into the contract.
 */
export type ReviewFlagLevel = 'green' | 'amber' | 'red';

export interface ICrmContractReviewTerm {
  field: string;
  /** As the contract field takes it (number, ISO day, true or false), or text for terms with no field. */
  value: unknown;
  quote: string;
  page?: number | null;
  /** The quote was found word for word in the text (Word files); unknown for PDFs. */
  verified: boolean | null;
  appliedAt?: Date;
}

export interface ICrmContractReview {
  _id: mongoose.Types.ObjectId;
  taskflowOrganizationId: mongoose.Types.ObjectId;
  contractId: mongoose.Types.ObjectId;
  documentId: mongoose.Types.ObjectId;
  documentVersion: number;
  comparedDocumentId?: mongoose.Types.ObjectId;
  comparedVersion?: number;
  terms: ICrmContractReviewTerm[];
  flags: Array<{ ruleId: string; ruleTitle: string; level: ReviewFlagLevel; clause: string; page?: number | null; explanation: string; fallback: string }>;
  obligations: Array<{ title: string; party: 'us' | 'customer'; recurrence: 'once' | 'monthly' | 'quarterly' | 'annual'; due: string | null; quote: string }>;
  changes: Array<{ summary: string; before: string; after: string }>;
  summary: string;
  aiActivityId?: string;
  createdBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<ICrmContractReview>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    contractId: { type: Schema.Types.ObjectId, ref: 'CrmContract', required: true },
    documentId: { type: Schema.Types.ObjectId, required: true },
    documentVersion: { type: Number, required: true },
    comparedDocumentId: { type: Schema.Types.ObjectId },
    comparedVersion: { type: Number },
    terms: {
      type: [
        new Schema(
          {
            field: { type: String, required: true },
            value: { type: Schema.Types.Mixed },
            quote: { type: String, default: '' },
            page: { type: Number, default: null },
            verified: { type: Boolean, default: null },
            appliedAt: { type: Date },
          },
          { _id: false }
        ),
      ],
      default: [],
    },
    flags: {
      type: [
        new Schema(
          {
            ruleId: { type: String, required: true },
            ruleTitle: { type: String, required: true },
            level: { type: String, enum: ['green', 'amber', 'red'], required: true },
            clause: { type: String, default: '' },
            page: { type: Number, default: null },
            explanation: { type: String, default: '' },
            fallback: { type: String, default: '' },
          },
          { _id: false }
        ),
      ],
      default: [],
    },
    obligations: {
      type: [
        new Schema(
          {
            title: { type: String, required: true },
            party: { type: String, enum: ['us', 'customer'], required: true },
            recurrence: { type: String, enum: ['once', 'monthly', 'quarterly', 'annual'], default: 'once' },
            due: { type: String, default: null },
            quote: { type: String, default: '' },
          },
          { _id: false }
        ),
      ],
      default: [],
    },
    changes: {
      type: [new Schema({ summary: { type: String, required: true }, before: { type: String, default: '' }, after: { type: String, default: '' } }, { _id: false })],
      default: [],
    },
    summary: { type: String, default: '' },
    aiActivityId: { type: String },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);
schema.index({ contractId: 1, createdAt: -1 });

export const CrmContractReview = mongoose.model<ICrmContractReview>('CrmContractReview', schema);
