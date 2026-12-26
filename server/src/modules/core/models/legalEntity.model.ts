import mongoose, { Schema } from 'mongoose';

/** Tax registrations a legal entity can hold (AUT-195). */
export const TAX_REGISTRATION_TYPES = ['GSTIN', 'PAN', 'TAN', 'VAT', 'EIN', 'ABN', 'TRN', 'CIN', 'OTHER'] as const;
export type TaxRegistrationType = (typeof TAX_REGISTRATION_TYPES)[number];

/**
 * A company or branch that issues documents (AUT-195): its own legal name, structured address, tax registrations,
 * bank accounts, logo and default currency. Invoices, bills, payslips, purchase orders and contracts point at one.
 */
export interface ILegalEntity {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  name: string;
  legalName?: string;
  isDefault: boolean;
  archived: boolean;
  address: { line1?: string; line2?: string; city?: string; state?: string; stateCode?: string; postalCode?: string; country?: string };
  taxRegistrations: Array<{ type: TaxRegistrationType; number: string; label?: string }>;
  bankAccounts: Array<{
    _id?: mongoose.Types.ObjectId;
    label?: string;
    bankName?: string;
    accountName?: string;
    /** Encrypted; only the last four digits are shown unless someone who manages the company asks. */
    accountNumberEnc?: string;
    accountLast4?: string;
    ifsc?: string;
    swift?: string;
    iban?: string;
    routingNumber?: string;
    currencyCode?: string;
    isDefault?: boolean;
  }>;
  logoUrl?: string;
  defaultCurrencyCode?: string;
  email?: string;
  phone?: string;
  website?: string;
  createdBy?: mongoose.Types.ObjectId;
}

const schema = new Schema<ILegalEntity>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 200 },
    legalName: { type: String, trim: true, maxlength: 300 },
    isDefault: { type: Boolean, default: false },
    archived: { type: Boolean, default: false },
    address: {
      type: new Schema(
        { line1: String, line2: String, city: String, state: String, stateCode: String, postalCode: String, country: String },
        { _id: false }
      ),
      default: {},
    },
    taxRegistrations: {
      type: [new Schema({ type: { type: String, enum: TAX_REGISTRATION_TYPES, required: true }, number: { type: String, required: true, trim: true }, label: String }, { _id: false })],
      default: [],
    },
    bankAccounts: {
      type: [
        new Schema({
          label: String,
          bankName: String,
          accountName: String,
          accountNumberEnc: String,
          accountLast4: String,
          ifsc: String,
          swift: String,
          iban: String,
          routingNumber: String,
          currencyCode: String,
          isDefault: Boolean,
        }),
      ],
      default: [],
    },
    logoUrl: { type: String, trim: true },
    defaultCurrencyCode: { type: String, uppercase: true, trim: true },
    email: { type: String, trim: true },
    phone: { type: String, trim: true },
    website: { type: String, trim: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);
// One default entity per workspace.
schema.index({ taskflowOrganizationId: 1, isDefault: 1 }, { unique: true, partialFilterExpression: { isDefault: true }, name: 'one_default_entity' });

export const LegalEntity = mongoose.model<ILegalEntity>('LegalEntity', schema);
