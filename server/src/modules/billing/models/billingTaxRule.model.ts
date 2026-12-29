import mongoose, { Document, Schema } from 'mongoose';

export interface IBillingTaxRule extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  name: string;
  code: string;
  rate: number;
  jurisdiction?: string;
  hsnSac?: string;
  inclusive: boolean;
  /** Parts of the tax shown and posted separately, e.g. CGST 9% + SGST 9% (AUT-149). Their rates add up to `rate`. */
  components?: { name: string; rate: number }[];
  enabled: boolean;
  notes?: string;
  /** When the rate applies (AUT-267). A new rate is a new rule; invoices already made keep the rate they were made with. */
  validFrom?: Date | null;
  validTo?: Date | null;
  /** A starter rule added from the shipped list: its key, the page its rate was read from and the day it was checked. */
  standardKey?: string;
  sourceUrl?: string;
  checkedOn?: string;
  createdAt: Date;
  updatedAt: Date;
}

const billingTaxRuleSchema = new Schema<IBillingTaxRule>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    name: { type: String, required: true, trim: true },
    code: { type: String, required: true, trim: true },
    rate: { type: Number, required: true, min: 0 },
    jurisdiction: { type: String },
    hsnSac: { type: String },
    inclusive: { type: Boolean, default: false },
    components: {
      type: [new Schema({ name: { type: String, required: true, trim: true }, rate: { type: Number, required: true, min: 0 } }, { _id: false })],
      default: undefined,
    },
    enabled: { type: Boolean, default: true },
    notes: { type: String },
    validFrom: { type: Date, default: null },
    validTo: { type: Date, default: null },
    standardKey: { type: String },
    sourceUrl: { type: String },
    checkedOn: { type: String },
  },
  { timestamps: true }
);

billingTaxRuleSchema.index({ taskflowOrganizationId: 1, code: 1 }, { unique: true });

export const BillingTaxRule = mongoose.model<IBillingTaxRule>('BillingTaxRule', billingTaxRuleSchema);
