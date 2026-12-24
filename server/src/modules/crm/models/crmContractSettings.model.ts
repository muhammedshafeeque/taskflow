import mongoose, { Document, Schema } from 'mongoose';

/** Workspace-wide contract rules (AUT-137). */
export interface ICrmContractSettings extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  /** A draft contract becomes active only once fully signed, or with a copy signed outside Atrium and a reason. */
  requireSignatureToActivate: boolean;
  updatedBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<ICrmContractSettings>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true },
    requireSignatureToActivate: { type: Boolean, default: false },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

export const CrmContractSettings = mongoose.model<ICrmContractSettings>('CrmContractSettings', schema);
