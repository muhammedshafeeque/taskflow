import mongoose, { Document, Schema } from 'mongoose';

/** Workspace-wide contract rules (AUT-137). */
export interface ICrmContractSettings extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  /** A draft contract becomes active only once fully signed, or with a copy signed outside Atrium and a reason. */
  requireSignatureToActivate: boolean;
  /** Renewal reminders, in days before the notice deadline (or the renewal date when there is no notice period) (AUT-139). */
  renewalReminderDays: number[];
  /** Make a renewal deal for each active contract this many days before its notice deadline. */
  renewalDealsEnabled: boolean;
  renewalDealLeadDays: number;
  /** The pipeline renewal deals go into; the default pipeline when unset. */
  renewalPipelineId?: mongoose.Types.ObjectId;
  updatedBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<ICrmContractSettings>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true },
    requireSignatureToActivate: { type: Boolean, default: false },
    renewalReminderDays: { type: [Number], default: undefined },
    renewalDealsEnabled: { type: Boolean, default: true },
    renewalDealLeadDays: { type: Number, default: 30, min: 0, max: 365 },
    renewalPipelineId: { type: Schema.Types.ObjectId, ref: 'CrmPipeline' },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

export const CrmContractSettings = mongoose.model<ICrmContractSettings>('CrmContractSettings', schema);
