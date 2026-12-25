import mongoose, { Schema } from 'mongoose';

/**
 * One counter per workspace and numbering period (AUT-148). Numbers come from an atomic `$inc`, so two invoices made
 * at the same moment never get the same number, and a number is never handed out twice, even after a delete.
 */
const billingNumberCounterSchema = new Schema(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
    /** What is numbered and the full prefix it numbers under, e.g. `invoice:INV-2026-`. */
    scope: { type: String, required: true },
    seq: { type: Number, required: true, default: 0 },
  },
  { timestamps: true }
);
billingNumberCounterSchema.index({ taskflowOrganizationId: 1, scope: 1 }, { unique: true });

export const BillingNumberCounter = mongoose.model('BillingNumberCounter', billingNumberCounterSchema);
