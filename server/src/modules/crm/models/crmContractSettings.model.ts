import mongoose, { Document, Schema } from 'mongoose';

/** Workspace-wide contract rules (AUT-137). */
export interface ICrmContractSettings extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  /** A draft contract becomes active only once fully signed, or with a copy signed outside Atrium and a reason. */
  requireSignatureToActivate: boolean;
  /** An amendment is applied only once its document is signed by the contract's signers (AUT-296). */
  requireSignedAmendments?: boolean;
  /** Renewal reminders, in days before the notice deadline (or the renewal date when there is no notice period) (AUT-139). */
  renewalReminderDays: number[];
  /** Make a renewal deal for each active contract this many days before its notice deadline. */
  renewalDealsEnabled: boolean;
  renewalDealLeadDays: number;
  /** The pipeline renewal deals go into; the default pipeline when unset. */
  renewalPipelineId?: mongoose.Types.ObjectId;
  /** A renewal won through a renewal deal that raises the value goes through the contract approval chain (AUT-302). Default on. */
  renewalsNeedApproval?: boolean;
  /** The workspace's clause playbook for the AI contract review (AUT-144). No rules are built in. */
  reviewPlaybook?: Array<{ _id: mongoose.Types.ObjectId; title: string; rule: string; severity: 'amber' | 'red'; fallback?: string; kinds?: string[] }>;
  /** When set, a contract whose current agreement has red flags needs one of them to approve before signing or activation. */
  redFlagApproverIds?: mongoose.Types.ObjectId[];
  updatedBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<ICrmContractSettings>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true },
    requireSignatureToActivate: { type: Boolean, default: false },
    requireSignedAmendments: { type: Boolean, default: false },
    renewalReminderDays: { type: [Number], default: undefined },
    renewalDealsEnabled: { type: Boolean, default: true },
    renewalDealLeadDays: { type: Number, default: 30, min: 0, max: 365 },
    renewalPipelineId: { type: Schema.Types.ObjectId, ref: 'CrmPipeline' },
    renewalsNeedApproval: { type: Boolean },
    reviewPlaybook: {
      type: [
        new Schema(
          {
            title: { type: String, required: true, trim: true, maxlength: 200 },
            rule: { type: String, required: true, trim: true, maxlength: 2000 },
            severity: { type: String, enum: ['amber', 'red'], default: 'red' },
            fallback: { type: String, trim: true, maxlength: 4000 },
            kinds: { type: [String], default: undefined },
          },
          { _id: true }
        ),
      ],
      default: undefined,
    },
    redFlagApproverIds: { type: [{ type: Schema.Types.ObjectId, ref: 'User' }], default: undefined },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

export const CrmContractSettings = mongoose.model<ICrmContractSettings>('CrmContractSettings', schema);
