import mongoose, { Schema, type Document } from 'mongoose';

/**
 * One payment from a customer (AUT-150). It keeps the day the money came in, how it came, its reference, the fees taken
 * by the bank or gateway and the tax the customer withheld (TDS). One payment can settle several invoices; anything not
 * applied to an invoice stays on the payment as the customer's credit, to apply later or refund.
 */
export const BILLING_PAYMENT_METHODS = ['bank_transfer', 'card', 'cash', 'cheque', 'upi', 'gateway', 'other'] as const;
export type BillingPaymentMethod = (typeof BILLING_PAYMENT_METHODS)[number];
export type BillingPaymentStatus = 'recorded' | 'reversed' | 'refunded';

export interface IBillingPaymentAllocation {
  invoiceId: mongoose.Types.ObjectId;
  /** What was applied to the invoice. */
  amount: number;
  /** How much of it a refund later took back off the invoice, or a void of the invoice moved to credit (AUT-309). */
  returned: number;
  appliedAt: Date;
}

export interface IBillingPaymentRefund {
  date: Date;
  amount: number;
  reference?: string;
  reason?: string;
  journalRef: string;
  createdBy?: mongoose.Types.ObjectId;
  createdAt: Date;
}

export interface IBillingPayment extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  accountId: mongoose.Types.ObjectId;
  date: Date;
  method: BillingPaymentMethod;
  reference?: string;
  currency: string;
  /** What the customer paid in total: the invoices it settles plus any credit left over. */
  amount: number;
  /** Taken by the bank or gateway, so it never reached the bank account. */
  fees: number;
  /** Tax the customer withheld and paid to the tax office for us (TDS). */
  taxWithheld: number;
  /** Ledger account the money went to; the default bank account when empty. */
  bankLedgerAccountId?: mongoose.Types.ObjectId;
  allocations: IBillingPaymentAllocation[];
  /** Not applied to any invoice: the customer's credit. */
  unappliedAmount: number;
  refundedAmount: number;
  refunds: IBillingPaymentRefund[];
  status: BillingPaymentStatus;
  reversedAt?: Date;
  reversedBy?: mongoose.Types.ObjectId;
  reverseReason?: string;
  source: 'manual' | 'gateway' | 'bank_match';
  /** The journal entry's source id, so a matched bank line finds its entry again (AUT-117). */
  journalRef: string;
  notes?: string;
  createdBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const allocationSchema = new Schema<IBillingPaymentAllocation>(
  {
    invoiceId: { type: Schema.Types.ObjectId, ref: 'BillingInvoice', required: true },
    amount: { type: Number, required: true, min: 0 },
    returned: { type: Number, default: 0, min: 0 },
    appliedAt: { type: Date, default: () => new Date() },
  },
  { _id: false }
);

const refundSchema = new Schema<IBillingPaymentRefund>(
  {
    date: { type: Date, required: true },
    amount: { type: Number, required: true, min: 0 },
    reference: { type: String, trim: true },
    reason: { type: String, trim: true },
    journalRef: { type: String, required: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    createdAt: { type: Date, default: () => new Date() },
  },
  { _id: false }
);

const billingPaymentSchema = new Schema<IBillingPayment>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    accountId: { type: Schema.Types.ObjectId, ref: 'CrmAccount', required: true, index: true },
    date: { type: Date, required: true },
    method: { type: String, enum: BILLING_PAYMENT_METHODS, default: 'bank_transfer' },
    reference: { type: String, trim: true },
    currency: { type: String, required: true },
    amount: { type: Number, required: true, min: 0 },
    fees: { type: Number, default: 0, min: 0 },
    taxWithheld: { type: Number, default: 0, min: 0 },
    bankLedgerAccountId: { type: Schema.Types.ObjectId, ref: 'LedgerAccount' },
    allocations: { type: [allocationSchema], default: [] },
    unappliedAmount: { type: Number, default: 0, min: 0 },
    refundedAmount: { type: Number, default: 0, min: 0 },
    refunds: { type: [refundSchema], default: [] },
    status: { type: String, enum: ['recorded', 'reversed', 'refunded'], default: 'recorded', index: true },
    reversedAt: { type: Date },
    reversedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    reverseReason: { type: String, trim: true },
    source: { type: String, enum: ['manual', 'gateway', 'bank_match'], default: 'manual' },
    journalRef: { type: String, required: true },
    notes: { type: String, trim: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

billingPaymentSchema.index({ taskflowOrganizationId: 1, 'allocations.invoiceId': 1 });
billingPaymentSchema.index({ taskflowOrganizationId: 1, date: -1 });

export const BillingPayment = mongoose.model<IBillingPayment>('BillingPayment', billingPaymentSchema);
