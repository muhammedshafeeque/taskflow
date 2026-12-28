import mongoose, { Document, Schema } from 'mongoose';
import { baseCurrencyDefault } from '../../core/baseCurrency';

export type CrmDealStatus = 'open' | 'won' | 'lost';

export interface ICrmDealLineItem {
  description: string;
  quantity: number;
  unitPrice: number;
  billingType: 'fixed' | 'hourly' | 'milestone';
}

export interface ICrmDeal extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  accountId?: mongoose.Types.ObjectId;
  customerOrgId?: mongoose.Types.ObjectId;
  contactId?: mongoose.Types.ObjectId;
  pipelineId: mongoose.Types.ObjectId;
  stageId: mongoose.Types.ObjectId;
  title: string;
  value: number;
  currency: string;
  probability: number;
  expectedCloseDate?: Date;
  ownerId?: mongoose.Types.ObjectId;
  status: CrmDealStatus;
  /** When the deal was last marked won (AUT-48); cleared when it leaves won. Older deals fall back to updatedAt. */
  wonAt?: Date;
  winReason?: string;
  lossReason?: string;
  competitorNotes?: string;
  lineItems: ICrmDealLineItem[];
  projectId?: mongoose.Types.ObjectId;
  leadId?: mongoose.Types.ObjectId;
  /** Sales territory (AUT-47): the lead's, else matched on the account, unless territoryManual. */
  territoryId?: mongoose.Types.ObjectId;
  territoryManual?: boolean;
  /** Set on a renewal deal: the contract it renews (AUT-139). Winning renews it, losing lets it expire. */
  renewalOfContractId?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const lineItemSchema = new Schema(
  {
    description: { type: String, required: true },
    quantity: { type: Number, default: 1 },
    unitPrice: { type: Number, default: 0 },
    billingType: { type: String, enum: ['fixed', 'hourly', 'milestone'], default: 'fixed' },
  },
  { _id: false }
);

const crmDealSchema = new Schema<ICrmDeal>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    accountId: { type: Schema.Types.ObjectId, ref: 'CrmAccount', index: true },
    customerOrgId: { type: Schema.Types.ObjectId, ref: 'CustomerOrg', index: true },
    contactId: { type: Schema.Types.ObjectId, ref: 'CrmContact' },
    pipelineId: { type: Schema.Types.ObjectId, ref: 'CrmPipeline', required: true },
    stageId: { type: Schema.Types.ObjectId, ref: 'CrmStage', required: true },
    title: { type: String, required: true, trim: true },
    value: { type: Number, default: 0 },
    currency: { type: String, required: true },
    probability: { type: Number, default: 0, min: 0, max: 100 },
    expectedCloseDate: { type: Date },
    ownerId: { type: Schema.Types.ObjectId, ref: 'User' },
    status: { type: String, enum: ['open', 'won', 'lost'], default: 'open' },
    wonAt: { type: Date },
    winReason: { type: String },
    lossReason: { type: String },
    competitorNotes: { type: String },
    lineItems: { type: [lineItemSchema], default: [] },
    projectId: { type: Schema.Types.ObjectId, ref: 'Project' },
    leadId: { type: Schema.Types.ObjectId, ref: 'CrmLead' },
    territoryId: { type: Schema.Types.ObjectId, ref: 'CrmTerritory', index: true },
    territoryManual: { type: Boolean },
    renewalOfContractId: { type: Schema.Types.ObjectId, ref: 'CrmContract', index: true },
  },
  { timestamps: true }
);

crmDealSchema.index({ taskflowOrganizationId: 1, status: 1, wonAt: 1 });

crmDealSchema.plugin(baseCurrencyDefault);
export const CrmDeal = mongoose.model<ICrmDeal>('CrmDeal', crmDealSchema);
