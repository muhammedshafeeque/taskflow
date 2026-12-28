import mongoose, { Schema } from 'mongoose';

/**
 * AUT-249: a workspace's online payment account. Secrets are stored encrypted (utils/secretCrypto) and never sent
 * back. Each account has its own webhook address (webhookId), so a webhook is checked with that account's secret
 * and can only touch that workspace's invoices. Changing provider makes a new account and switches the old one off,
 * so payment links made with the old one still resolve to it.
 */
export type PaymentProviderId = 'razorpay' | 'stripe';

export interface IPaymentAccount {
  _id: mongoose.Types.ObjectId;
  taskflowOrganizationId: mongoose.Types.ObjectId;
  provider: PaymentProviderId;
  mode: 'test' | 'live';
  /** Razorpay key id, or Stripe's publishable key; not secret. */
  publicKey?: string;
  secretEnc?: string;
  webhookSecretEnc?: string;
  webhookId: string;
  active: boolean;
  createdBy?: mongoose.Types.ObjectId;
  updatedBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IPaymentAccount>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    provider: { type: String, enum: ['razorpay', 'stripe'], required: true },
    mode: { type: String, enum: ['test', 'live'], default: 'test' },
    publicKey: { type: String, trim: true },
    secretEnc: { type: String, select: false },
    webhookSecretEnc: { type: String, select: false },
    webhookId: { type: String, required: true, unique: true },
    active: { type: Boolean, default: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);
// One switched-on account per workspace.
schema.index({ taskflowOrganizationId: 1, active: 1 }, { unique: true, partialFilterExpression: { active: true } });

export const PaymentAccount = mongoose.model<IPaymentAccount>('PaymentAccount', schema);
