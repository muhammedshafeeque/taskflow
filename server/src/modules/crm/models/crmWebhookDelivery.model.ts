import mongoose, { Document, Schema } from 'mongoose';

/**
 * AUT-442: one event sent to one workspace webhook. The body is kept as sent, so a retry or a resend carries the
 * same bytes and the same signature. Deliveries are kept for 30 days.
 */
export type WebhookDeliveryStatus = 'pending' | 'succeeded' | 'failed';

export interface ICrmWebhookDelivery extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  webhookId: mongoose.Types.ObjectId;
  event: string;
  body: string;
  status: WebhookDeliveryStatus;
  attempts: number;
  nextAttemptAt: Date | null;
  lastAttemptAt: Date | null;
  lastStatusCode: number | null;
  lastError: string | null;
  lastDurationMs: number | null;
  deliveredAt: Date | null;
  test: boolean;
  resentFrom: mongoose.Types.ObjectId | null;
  createdBy: mongoose.Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<ICrmWebhookDelivery>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    webhookId: { type: Schema.Types.ObjectId, ref: 'CrmWebhook', required: true },
    event: { type: String, required: true },
    body: { type: String, required: true },
    status: { type: String, enum: ['pending', 'succeeded', 'failed'], default: 'pending' },
    attempts: { type: Number, default: 0 },
    nextAttemptAt: { type: Date, default: null },
    lastAttemptAt: { type: Date, default: null },
    lastStatusCode: { type: Number, default: null },
    lastError: { type: String, default: null },
    lastDurationMs: { type: Number, default: null },
    deliveredAt: { type: Date, default: null },
    test: { type: Boolean, default: false },
    resentFrom: { type: Schema.Types.ObjectId, ref: 'CrmWebhookDelivery', default: null },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);

schema.index({ webhookId: 1, createdAt: -1 });
schema.index({ status: 1, nextAttemptAt: 1 });
schema.index({ createdAt: 1 }, { expireAfterSeconds: 30 * 24 * 3600 });

export const CrmWebhookDelivery = mongoose.model<ICrmWebhookDelivery>('CrmWebhookDelivery', schema);
