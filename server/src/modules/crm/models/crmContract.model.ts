import mongoose, { Document, Schema } from 'mongoose';

export type CrmContractBillingCycle = 'monthly' | 'quarterly' | 'annual' | 'one_time';
export type CrmContractKind = 'msa' | 'retainer' | 'amc' | 'hourly' | 'other';
export type CrmContractStatus = 'draft' | 'active' | 'expired' | 'cancelled';
export type CrmContractRenewalAction = 'auto_renewed' | 'expired';

/** One entry per automatic renewal or expiry (AUT-131). */
export interface ICrmContractRenewal {
  at: Date;
  action: CrmContractRenewalAction;
  previousEndDate?: Date;
  newEndDate?: Date;
  terms?: number;
  by: 'system';
}

export type CrmContractSupportPeriod = 'lifelong_with_payment' | 'from_prod_release' | 'from_last_invoice';

export interface ICrmContract extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  accountId?: mongoose.Types.ObjectId;
  customerOrgId?: mongoose.Types.ObjectId;
  dealId?: mongoose.Types.ObjectId;
  projectId?: mongoose.Types.ObjectId;
  /** The accepted quotation this draft contract was made from (one contract per quotation). */
  quoteId?: mongoose.Types.ObjectId;
  title: string;
  kind: CrmContractKind;
  value: number;
  currency: string;
  billingCycle: CrmContractBillingCycle;
  startDate: Date;
  endDate?: Date;
  renewalDate?: Date;
  autoRenew: boolean;
  hoursIncluded?: number;
  /** Legacy hand-typed figure; hours used are now calculated (AUT-134). */
  hoursUsed?: number;
  /** Hours already used before tracking started, counted in the first billing period. */
  openingHoursUsed?: number;
  /** Count only billable time against the included hours. */
  billableOnly?: boolean;
  hourlyRate?: number;
  supportPeriod?: CrmContractSupportPeriod;
  supportDurationMonths?: number;
  prodReleaseDate?: Date;
  status: CrmContractStatus;
  slaPolicyId?: mongoose.Types.ObjectId;
  notes?: string;
  renewalHistory?: ICrmContractRenewal[];
  /** Every status change, with who made it and why (AUT-135). */
  statusHistory?: Array<{ at: Date; from: CrmContractStatus; to: CrmContractStatus; by?: mongoose.Types.ObjectId; reason?: string }>;
  cancelReason?: string;
  cancelledAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const crmContractSchema = new Schema<ICrmContract>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    accountId: { type: Schema.Types.ObjectId, ref: 'CrmAccount', index: true },
    customerOrgId: { type: Schema.Types.ObjectId, ref: 'CustomerOrg', index: true },
    dealId: { type: Schema.Types.ObjectId, ref: 'CrmDeal' },
    projectId: { type: Schema.Types.ObjectId, ref: 'Project' },
    quoteId: { type: Schema.Types.ObjectId, ref: 'CrmQuote' },
    title: { type: String, required: true },
    kind: { type: String, enum: ['msa', 'retainer', 'amc', 'hourly', 'other'], default: 'other', index: true },
    value: { type: Number, default: 0 },
    currency: { type: String, default: 'USD' },
    billingCycle: { type: String, enum: ['monthly', 'quarterly', 'annual', 'one_time'], default: 'monthly' },
    startDate: { type: Date, required: true },
    endDate: { type: Date },
    renewalDate: { type: Date, index: true },
    autoRenew: { type: Boolean, default: false },
    hoursIncluded: { type: Number },
    hoursUsed: { type: Number, default: 0 },
    openingHoursUsed: { type: Number, min: 0 },
    billableOnly: { type: Boolean, default: false },
    hourlyRate: { type: Number },
    supportPeriod: {
      type: String,
      enum: ['lifelong_with_payment', 'from_prod_release', 'from_last_invoice'],
    },
    supportDurationMonths: { type: Number },
    prodReleaseDate: { type: Date },
    status: { type: String, enum: ['draft', 'active', 'expired', 'cancelled'], default: 'draft', index: true },
    slaPolicyId: { type: Schema.Types.ObjectId, ref: 'SlaPolicy' },
    notes: { type: String },
    statusHistory: {
      type: [
        new Schema(
          {
            at: { type: Date, required: true },
            from: { type: String, required: true },
            to: { type: String, required: true },
            by: { type: Schema.Types.ObjectId, ref: 'User' },
            reason: { type: String, maxlength: 1000 },
          },
          { _id: false }
        ),
      ],
      default: undefined,
    },
    cancelReason: { type: String, maxlength: 1000 },
    cancelledAt: { type: Date },
    renewalHistory: {
      type: [
        new Schema(
          {
            at: { type: Date, required: true },
            action: { type: String, enum: ['auto_renewed', 'expired'], required: true },
            previousEndDate: { type: Date },
            newEndDate: { type: Date },
            terms: { type: Number },
            by: { type: String, default: 'system' },
          },
          { _id: false }
        ),
      ],
      default: undefined,
    },
  },
  { timestamps: true }
);

crmContractSchema.index({ taskflowOrganizationId: 1, kind: 1, status: 1 });
crmContractSchema.index({ taskflowOrganizationId: 1, renewalDate: 1 });
// The daily lifecycle job looks for active contracts whose end date has passed (AUT-131).
crmContractSchema.index({ status: 1, endDate: 1 });

// Retrying a quotation's handoff must never make a second contract for it (AUT-33).
crmContractSchema.index({ quoteId: 1 }, { unique: true, partialFilterExpression: { quoteId: { $type: 'objectId' } } });

export const CrmContract = mongoose.model<ICrmContract>('CrmContract', crmContractSchema);
