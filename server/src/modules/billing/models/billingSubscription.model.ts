import mongoose, { Document, Schema } from 'mongoose';
import { baseCurrencyDefault } from '../../core/baseCurrency';

export type BillingSubscriptionStatus = 'active' | 'paused' | 'cancelled' | 'trial';
export type BillingSubscriptionCycle = 'monthly' | 'quarterly' | 'annual';
export type BillingSubscriptionTiming = 'advance' | 'arrears';

/** A charge or credit waiting for the next invoice, e.g. from a mid-cycle seat change (AUT-152). */
export interface IBillingSubscriptionAdjustment {
  _id?: mongoose.Types.ObjectId;
  kind: 'proration';
  description: string;
  amount: number;
  periodStart?: Date;
  periodEnd?: Date;
  createdAt: Date;
  createdBy?: mongoose.Types.ObjectId;
  /** Set once the adjustment is on an invoice. */
  invoiceId?: mongoose.Types.ObjectId;
}

/** Usage billed on top of the plan, for the period that just ended (AUT-152). */
export interface IBillingSubscriptionUsage {
  /** Billable time logged on these projects. */
  projectIds?: mongoose.Types.ObjectId[];
  hourlyRate?: number;
  includedHours?: number;
  /** Service tickets raised by the subscription's account. */
  ticketRate?: number;
  includedTickets?: number;
}

export interface IBillingSubscription extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  accountId: mongoose.Types.ObjectId;
  contractId?: mongoose.Types.ObjectId;
  /** Tax rule for this subscription's invoices (AUT-149). */
  taxRuleId?: mongoose.Types.ObjectId;
  name: string;
  planCode?: string;
  status: BillingSubscriptionStatus;
  billingCycle: BillingSubscriptionCycle;
  amount: number;
  currency: string;
  seats: number;
  unitPrice: number;
  startDate: Date;
  nextBillingDate?: Date;
  endDate?: Date;
  autoRenew: boolean;
  /** In advance: an invoice bills the period ahead ; in arrears: the period just ended (AUT-152). */
  billingTiming: BillingSubscriptionTiming;
  pendingAdjustments?: IBillingSubscriptionAdjustment[];
  usage?: IBillingSubscriptionUsage;
  notes?: string;
  createdBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const billingSubscriptionSchema = new Schema<IBillingSubscription>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    accountId: { type: Schema.Types.ObjectId, ref: 'CrmAccount', required: true, index: true },
    contractId: { type: Schema.Types.ObjectId, ref: 'CrmContract' },
    taxRuleId: { type: Schema.Types.ObjectId, ref: 'BillingTaxRule' },
    name: { type: String, required: true, trim: true },
    planCode: { type: String, trim: true },
    status: { type: String, enum: ['active', 'paused', 'cancelled', 'trial'], default: 'active', index: true },
    billingCycle: { type: String, enum: ['monthly', 'quarterly', 'annual'], default: 'monthly' },
    amount: { type: Number, default: 0 },
    currency: { type: String, required: true },
    seats: { type: Number, default: 1, min: 1 },
    unitPrice: { type: Number, default: 0 },
    startDate: { type: Date, required: true },
    nextBillingDate: { type: Date, index: true },
    endDate: { type: Date },
    autoRenew: { type: Boolean, default: true },
    billingTiming: { type: String, enum: ['advance', 'arrears'], default: 'advance' },
    pendingAdjustments: {
      type: [
        new Schema(
          {
            kind: { type: String, enum: ['proration'], default: 'proration' },
            description: { type: String, required: true, maxlength: 300 },
            amount: { type: Number, required: true },
            periodStart: { type: Date },
            periodEnd: { type: Date },
            createdAt: { type: Date, default: Date.now },
            createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
            invoiceId: { type: Schema.Types.ObjectId, ref: 'BillingInvoice' },
          },
          { _id: true }
        ),
      ],
      default: undefined,
    },
    usage: {
      projectIds: { type: [Schema.Types.ObjectId], ref: 'Project', default: undefined },
      hourlyRate: { type: Number, min: 0 },
      includedHours: { type: Number, min: 0 },
      ticketRate: { type: Number, min: 0 },
      includedTickets: { type: Number, min: 0 },
    },
    notes: { type: String },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

billingSubscriptionSchema.index({ taskflowOrganizationId: 1, status: 1 });
billingSubscriptionSchema.plugin(baseCurrencyDefault);

export const BillingSubscription = mongoose.model<IBillingSubscription>(
  'BillingSubscription',
  billingSubscriptionSchema
);
