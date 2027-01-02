import mongoose, { Document, Schema } from 'mongoose';

export interface ICrmWebhook extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  name: string;
  url: string;
  events: string[];
  secret: string;
  enabled: boolean;
  /** AUT-442: who added it; told when it is paused for failing. */
  createdBy?: mongoose.Types.ObjectId | null;
  /** Failed attempts in a row; a success sets it back to 0. */
  consecutiveFailures: number;
  /** Set when the webhook was paused because it kept failing. */
  autoPausedAt?: Date | null;
  lastDeliveryAt?: Date | null;
  lastDeliveryOk?: boolean | null;
  createdAt: Date;
  updatedAt: Date;
}

const crmWebhookSchema = new Schema<ICrmWebhook>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    name: { type: String, required: true },
    url: { type: String, required: true },
    events: { type: [String], default: [] },
    secret: { type: String, required: true },
    enabled: { type: Boolean, default: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    consecutiveFailures: { type: Number, default: 0 },
    autoPausedAt: { type: Date, default: null },
    lastDeliveryAt: { type: Date, default: null },
    lastDeliveryOk: { type: Boolean, default: null },
  },
  { timestamps: true }
);

export const CrmWebhook = mongoose.model<ICrmWebhook>('CrmWebhook', crmWebhookSchema);
