/** Finance capture (AUT-117): a receipt or vendor bill that was read, until it becomes an expense claim or a bill. */
import mongoose, { Schema } from 'mongoose';

/** One field read from the document. `low` marks what the person should look at before sending. */
export type Read<T> = { value: T | null; confidence: number; low: boolean; note?: string };

export interface IFinanceCapture {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  userId: mongoose.Types.ObjectId;
  kind: 'receipt' | 'bill';
  file: { key: string; url: string; name: string; mimeType: string; hash: string };
  /** What was read, as shown to the person. */
  fields: Record<string, unknown>;
  aiActivityId: mongoose.Types.ObjectId | null;
  /** The claim or bill it became. A capture is used once. */
  usedAs: { type: 'expense' | 'bill'; id: mongoose.Types.ObjectId } | null;
  createdAt: Date;
}

const captureSchema = new Schema<IFinanceCapture>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    kind: { type: String, enum: ['receipt', 'bill'], required: true },
    file: { key: String, url: String, name: String, mimeType: String, hash: { type: String, index: true } },
    fields: { type: Schema.Types.Mixed, default: {} },
    aiActivityId: { type: Schema.Types.ObjectId, default: null },
    usedAs: { type: new Schema({ type: String, id: Schema.Types.ObjectId }, { _id: false }), default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

export const FinanceCapture = mongoose.model<IFinanceCapture>('FinanceCapture', captureSchema);
