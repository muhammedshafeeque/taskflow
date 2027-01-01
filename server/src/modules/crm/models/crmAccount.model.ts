import mongoose, { Document, Schema } from 'mongoose';

export type CrmAccountType = 'prospect' | 'client' | 'partner' | 'vendor';

export interface ICrmAccount extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  name: string;
  type: CrmAccountType;
  industry?: string;
  /** The industry's key in the Industries pick list (AUT-263), when the text names one. */
  industryCode?: string;
  size?: string;
  website?: string;
  /** The customer's web domain, like acme.com (AUT-308). */
  domain?: string;
  /** The customer's main phone number (AUT-308). */
  phone?: string;
  billingAddress?: string;
  /** AUT-363: the address's postal code, city, state and country (two-letter), filled from PIN/ZIP suggestions. */
  billingPostalCode?: string;
  billingCity?: string;
  billingState?: string;
  billingCountry?: string;
  /** The customer's tax ID (GSTIN, VAT number…), checked against the country's format (AUT-366). */
  taxId?: string;
  tags: string[];
  ownerId?: mongoose.Types.ObjectId;
  healthScore?: number;
  parentAccountId?: mongoose.Types.ObjectId;
  customerOrgId?: mongoose.Types.ObjectId;
  projectIds: mongoose.Types.ObjectId[];
  customFields?: Record<string, unknown>;
  notes?: string;
  /** New projects and sprints for this customer are refused while set (AUT-105). */
  workPaused?: { at: Date; reason: string; by?: mongoose.Types.ObjectId };
  /** Tax rule for this customer's invoices, e.g. by place of supply (AUT-149). */
  billingTaxRuleId?: mongoose.Types.ObjectId;
  /** Currency this customer is invoiced in; empty = the workspace base currency (AUT-151). */
  billingCurrency?: string;
  /** Where invoices and payment reminders go (AUT-154). */
  billingEmail?: string;
  /** Who gets a copy of payment reminders, when a reminder step copies the account's CC (AUT-312). */
  billingCc?: string[];
  /** How dates and numbers are written on documents for this customer; empty = the workspace's (AUT-251). */
  documentDateFormat?: string | null;
  documentNumberFormat?: string | null;
  /** Payment reminders are not sent for this customer's invoices while set, e.g. during a dispute (AUT-154). */
  paymentRemindersPaused?: { at: Date; reason: string; by?: mongoose.Types.ObjectId };
  createdAt: Date;
  updatedAt: Date;
}

const crmAccountSchema = new Schema<ICrmAccount>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    name: { type: String, required: true, trim: true },
    type: { type: String, enum: ['prospect', 'client', 'partner', 'vendor'], default: 'client' },
    industry: { type: String },
    industryCode: { type: String },
    size: { type: String },
    website: { type: String },
    domain: { type: String, lowercase: true, trim: true },
    phone: { type: String, trim: true },
    billingAddress: { type: String },
    billingPostalCode: { type: String, trim: true },
    billingCity: { type: String, trim: true },
    billingState: { type: String, trim: true },
    billingCountry: { type: String, uppercase: true, trim: true },
    taxId: { type: String, uppercase: true, trim: true },
    tags: { type: [String], default: [] },
    ownerId: { type: Schema.Types.ObjectId, ref: 'User' },
    healthScore: { type: Number, min: 0, max: 100 },
    parentAccountId: { type: Schema.Types.ObjectId, ref: 'CrmAccount' },
    customerOrgId: { type: Schema.Types.ObjectId, ref: 'CustomerOrg', sparse: true },
    projectIds: { type: [{ type: Schema.Types.ObjectId, ref: 'Project' }], default: [] },
    customFields: { type: Schema.Types.Mixed },
    notes: { type: String },
    billingTaxRuleId: { type: Schema.Types.ObjectId, ref: 'BillingTaxRule' },
    billingCurrency: { type: String, uppercase: true, trim: true },
    billingEmail: { type: String, lowercase: true, trim: true },
    billingCc: { type: [{ type: String, lowercase: true, trim: true }], default: undefined },
    documentDateFormat: { type: String, default: null },
    documentNumberFormat: { type: String, default: null },
    paymentRemindersPaused: { type: new Schema({ at: Date, reason: String, by: { type: Schema.Types.ObjectId, ref: 'User' } }, { _id: false }), default: undefined },
    workPaused: { type: new Schema({ at: Date, reason: String, by: { type: Schema.Types.ObjectId, ref: 'User' } }, { _id: false }), default: undefined },
  },
  { timestamps: true }
);

crmAccountSchema.index({ taskflowOrganizationId: 1, name: 1 });
crmAccountSchema.index({ taskflowOrganizationId: 1, customerOrgId: 1 }, { sparse: true });

// Documents for it default to this legal entity (AUT-195).
crmAccountSchema.add({ legalEntityId: { type: Schema.Types.ObjectId, ref: 'LegalEntity' } } as never);
export const CrmAccount = mongoose.model<ICrmAccount>('CrmAccount', crmAccountSchema);
