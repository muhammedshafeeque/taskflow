import mongoose, { Document, Schema } from 'mongoose';
import { legalEntityPlugin } from '../../core/legalEntity.plugin';
import { baseCurrencyDefault } from '../../core/baseCurrency';

export type BillingInvoiceStatus = 'draft' | 'sent' | 'paid' | 'overdue' | 'void';

export type BillingInvoiceLineType =
  | 'hourly'
  | 'fixed'
  | 'milestone'
  | 'retainer'
  | 'amc'
  | 'support'
  | 'expense';

export interface IBillingInvoiceLine {
  description: string;
  quantity: number;
  /** Unit of the quantity (AUT-269): a key of the Units pick list, e.g. "hour" or "licence". Unset on older lines. */
  unit?: string;
  unitPrice: number;
  taxRate: number;
  amount: number;
  billingType?: BillingInvoiceLineType;
  category?: string;
  discountPercent?: number;
  periodStart?: Date;
  periodEnd?: Date;
  hsnSac?: string;
  sourceType?: 'manual' | 'subscription' | 'time' | 'milestone' | 'contract' | 'usage' | 'adjustment';
  sourceId?: string;
  /** The tax rule applied to this line (AUT-149). Lines without one are taxed at `taxRate` on top, as before. */
  taxRuleId?: mongoose.Types.ObjectId;
  /** The price already included the tax: `amount` is the net worked out from it. */
  taxInclusive?: boolean;
  /** Tax on this line, set when a tax rule was applied. */
  tax?: number;
  taxComponents?: { name: string; rate: number; amount: number }[];
}

export interface IBillingInvoiceTaxPart {
  name: string;
  rate: number;
  amount: number;
}

export interface IBillingInvoice extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  accountId: mongoose.Types.ObjectId;
  customerOrgId?: mongoose.Types.ObjectId;
  subscriptionId?: mongoose.Types.ObjectId;
  contractId?: mongoose.Types.ObjectId;
  /** The accepted quotation this draft invoice was made from (one invoice per quotation). */
  sourceQuoteId?: mongoose.Types.ObjectId;
  projectId?: mongoose.Types.ObjectId;
  number: string;
  status: BillingInvoiceStatus;
  issueDate: Date;
  dueDate?: Date;
  currency: string;
  subtotal: number;
  taxTotal: number;
  total: number;
  amountPaid: number;
  lines: IBillingInvoiceLine[];
  notes?: string;
  taxCode?: string;
  paymentTerms?: string;
  poNumber?: string;
  servicePeriodStart?: Date;
  servicePeriodEnd?: Date;
  postedToAccounts: boolean;
  /** An opening receivable from Opening balances (AUT-317): open to pay, but it posts nothing to the books. */
  openingBalance?: boolean;
  /** accountId: the workspace payment account that made it (AUT-249); unset for links made with the old server keys. */
  paymentLink?: { provider: 'razorpay' | 'stripe'; id: string; url: string; amount: number; currency: string; createdAt: Date; accountId?: mongoose.Types.ObjectId };
  /** Provider payment ids already applied — makes webhook retries idempotent. */
  paymentRefs?: string[];
  /** Each payment recorded, with its date, for statements (AUT-153). Older payments are only in amountPaid. */
  payments?: { amount: number; date: Date; ref?: string }[];
  /** Sum of credit notes issued against this invoice. */
  amountCredited?: number;
  /** Tax by part (e.g. CGST and SGST), from the tax rules applied to the lines (AUT-149). */
  taxBreakdown?: IBillingInvoiceTaxPart[];
  /** Made automatically while no tax rule could be chosen: it can't be sent until someone sets the tax (AUT-149). */
  taxNeedsReview?: boolean;
  /** Why it was voided, by whom and when (AUT-145). */
  voidReason?: string;
  voidedAt?: Date;
  voidedBy?: mongoose.Types.ObjectId;
  /** Payment reminders are not sent for this invoice while set (AUT-154). */
  remindersPaused?: { at: Date; reason: string; by?: mongoose.Types.ObjectId };
  /** Each payment reminder sent to the customer (AUT-154). */
  remindersSent?: { offsetDays: number; sentAt: Date; to: string; subject: string; cc?: string[]; manual?: boolean; by?: mongoose.Types.ObjectId }[];
  createdBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const taxPartSchema = new Schema({ name: { type: String, required: true }, rate: { type: Number, default: 0 }, amount: { type: Number, default: 0 } }, { _id: false });

const lineSchema = new Schema(
  {
    description: { type: String, required: true },
    quantity: { type: Number, default: 1 },
    unit: { type: String },
    unitPrice: { type: Number, default: 0 },
    taxRate: { type: Number, default: 0 },
    amount: { type: Number, default: 0 },
    billingType: {
      type: String,
      enum: ['hourly', 'fixed', 'milestone', 'retainer', 'amc', 'support', 'expense'],
      default: 'fixed',
    },
    category: { type: String },
    discountPercent: { type: Number, default: 0 },
    periodStart: { type: Date },
    periodEnd: { type: Date },
    hsnSac: { type: String },
    sourceType: { type: String, enum: ['manual', 'subscription', 'time', 'milestone', 'contract', 'usage', 'adjustment'], default: 'manual' },
    sourceId: { type: String },
    taxRuleId: { type: Schema.Types.ObjectId, ref: 'BillingTaxRule' },
    taxInclusive: { type: Boolean },
    tax: { type: Number },
    taxComponents: { type: [taxPartSchema], default: undefined },
  },
  { _id: false }
);

const billingInvoiceSchema = new Schema<IBillingInvoice>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    accountId: { type: Schema.Types.ObjectId, ref: 'CrmAccount', required: true, index: true },
    customerOrgId: { type: Schema.Types.ObjectId, ref: 'CustomerOrg', index: true },
    subscriptionId: { type: Schema.Types.ObjectId, ref: 'BillingSubscription' },
    contractId: { type: Schema.Types.ObjectId, ref: 'CrmContract' },
    sourceQuoteId: { type: Schema.Types.ObjectId, ref: 'CrmQuote' },
    projectId: { type: Schema.Types.ObjectId, ref: 'Project' },
    number: { type: String, required: true },
    status: {
      type: String,
      enum: ['draft', 'sent', 'paid', 'overdue', 'void'],
      default: 'draft',
      index: true,
    },
    issueDate: { type: Date, required: true },
    dueDate: { type: Date },
    currency: { type: String, required: true },
    subtotal: { type: Number, default: 0 },
    taxTotal: { type: Number, default: 0 },
    total: { type: Number, default: 0 },
    amountPaid: { type: Number, default: 0 },
    lines: { type: [lineSchema], default: [] },
    notes: { type: String },
    taxCode: { type: String },
    paymentTerms: { type: String },
    poNumber: { type: String },
    servicePeriodStart: { type: Date },
    servicePeriodEnd: { type: Date },
    postedToAccounts: { type: Boolean, default: false },
    openingBalance: { type: Boolean },
    paymentLink: {
      provider: { type: String, enum: ['razorpay', 'stripe'] },
      id: { type: String },
      url: { type: String },
      amount: { type: Number },
      currency: { type: String },
      createdAt: { type: Date },
      accountId: { type: Schema.Types.ObjectId, ref: 'PaymentAccount' },
    },
    paymentRefs: { type: [String], default: undefined },
    payments: {
      type: [new Schema({ amount: { type: Number, required: true }, date: { type: Date, required: true }, ref: { type: String } }, { _id: false })],
      default: undefined,
    },
    amountCredited: { type: Number, default: 0 },
    taxBreakdown: { type: [taxPartSchema], default: undefined },
    taxNeedsReview: { type: Boolean },
    voidReason: { type: String, maxlength: 1000 },
    voidedAt: { type: Date },
    voidedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    remindersPaused: { type: new Schema({ at: Date, reason: String, by: { type: Schema.Types.ObjectId, ref: 'User' } }, { _id: false }), default: undefined },
    remindersSent: {
      // cc: copies sent with it; manual: sent with Send reminder now, by whom (AUT-312).
      type: [new Schema({ offsetDays: Number, sentAt: Date, to: String, subject: String, cc: { type: [String], default: undefined }, manual: Boolean, by: { type: Schema.Types.ObjectId, ref: 'User' } }, { _id: false })],
      default: undefined,
    },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

billingInvoiceSchema.index({ taskflowOrganizationId: 1, number: 1 }, { unique: true });
// Retrying a quotation's handoff must never make a second invoice for it (AUT-33).
billingInvoiceSchema.index({ sourceQuoteId: 1 }, { unique: true, partialFilterExpression: { sourceQuoteId: { $type: 'objectId' } } });
billingInvoiceSchema.index({ taskflowOrganizationId: 1, status: 1, dueDate: 1 });

// The legal entity that issues it (AUT-195).
billingInvoiceSchema.plugin(legalEntityPlugin, { projectField: 'projectId', accountField: 'accountId' });
billingInvoiceSchema.plugin(baseCurrencyDefault);
export const BillingInvoice = mongoose.model<IBillingInvoice>('BillingInvoice', billingInvoiceSchema);
