import mongoose, { Document, Schema } from 'mongoose';

export interface IAttachment extends Document {
  issue: mongoose.Types.ObjectId;
  url: string;
  originalName: string;
  mimeType: string;
  size: number;
  uploadedBy: mongoose.Types.ObjectId;
  adoAttachmentId?: string;
  /** Soft delete (AUT-289): hidden from the issue, restorable for 30 days, then the file and the record are removed. */
  deletedAt?: Date | null;
  deletedBy?: mongoose.Types.ObjectId | null;
  createdAt: Date;
}

const attachmentSchema = new Schema<IAttachment>(
  {
    issue: { type: Schema.Types.ObjectId, ref: 'Issue', required: true },
    url: { type: String, required: true },
    originalName: { type: String, required: true },
    mimeType: { type: String, required: true },
    size: { type: Number, required: true },
    uploadedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    adoAttachmentId: { type: String },
    deletedAt: { type: Date, default: null },
    deletedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

attachmentSchema.index({ issue: 1 });
attachmentSchema.index({ deletedAt: 1 }, { partialFilterExpression: { deletedAt: { $type: 'date' } } });
attachmentSchema.index({ url: 1 });
attachmentSchema.index({ issue: 1, adoAttachmentId: 1 }, { unique: true, sparse: true });

export const Attachment = mongoose.model<IAttachment>('Attachment', attachmentSchema);
