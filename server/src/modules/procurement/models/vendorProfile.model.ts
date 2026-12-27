import mongoose, { Schema } from 'mongoose';

/**
 * What Procurement keeps about a vendor beside its CRM account (AUT-200): approval and active state, tax registrations,
 * bank accounts for paying it (account number and IBAN encrypted at rest, as for staff bank details in AUT-60),
 * payment terms, contacts and documents. Kept apart from the CRM account so CRM screens never carry bank details.
 * A vendor with no profile yet counts as approved and active.
 */
export const VENDOR_TAX_KINDS = ['gstin', 'vat', 'pan', 'ein', 'tin', 'other'] as const;
export const VENDOR_DOC_KINDS = ['registration', 'tax_certificate', 'nda', 'insurance', 'contract', 'bank_letter', 'other'] as const;
export const VENDOR_ROUTING_TYPES = ['ifsc', 'sort_code', 'aba', 'bsb', 'swift', 'other'] as const;

export interface IVendorBankAccount {
  _id: mongoose.Types.ObjectId;
  accountName: string;
  bankName?: string;
  accountNumberEnc: string;
  ibanEnc?: string;
  last4: string;
  routingType: (typeof VENDOR_ROUTING_TYPES)[number];
  routingCode: string;
  currency?: string;
  primary: boolean;
  addedBy?: mongoose.Types.ObjectId;
  addedAt: Date;
}

export interface IVendorProfile {
  _id: mongoose.Types.ObjectId;
  taskflowOrganizationId: mongoose.Types.ObjectId;
  accountId: mongoose.Types.ObjectId;
  approvalStatus: 'approved' | 'pending_approval' | 'rejected';
  submittedBy?: mongoose.Types.ObjectId;
  submittedAt?: Date;
  decidedBy?: mongoose.Types.ObjectId;
  decidedAt?: Date;
  decisionNote?: string;
  active: boolean;
  deactivatedAt?: Date;
  deactivatedBy?: mongoose.Types.ObjectId;
  deactivationReason?: string;
  taxRegistrations: Array<{ _id: mongoose.Types.ObjectId; kind: (typeof VENDOR_TAX_KINDS)[number]; number: string; country?: string }>;
  bankAccounts: IVendorBankAccount[];
  /** Days from the bill date to its due date for this vendor's bills. Unset: 30. */
  paymentTermsDays?: number;
  contacts: Array<{ _id: mongoose.Types.ObjectId; name: string; email?: string; phone?: string; role?: string; primary: boolean }>;
  documents: Array<{
    _id: mongoose.Types.ObjectId;
    kind: (typeof VENDOR_DOC_KINDS)[number];
    title: string;
    key: string;
    originalName: string;
    mimeType: string;
    size: number;
    expiresOn?: Date;
    uploadedBy?: mongoose.Types.ObjectId;
    uploadedAt: Date;
  }>;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IVendorProfile>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    accountId: { type: Schema.Types.ObjectId, ref: 'CrmAccount', required: true },
    approvalStatus: { type: String, enum: ['approved', 'pending_approval', 'rejected'], default: 'approved', index: true },
    submittedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    submittedAt: { type: Date },
    decidedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    decidedAt: { type: Date },
    decisionNote: { type: String, maxlength: 500 },
    active: { type: Boolean, default: true },
    deactivatedAt: { type: Date },
    deactivatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    deactivationReason: { type: String, maxlength: 500 },
    taxRegistrations: {
      type: [{ kind: { type: String, enum: VENDOR_TAX_KINDS, required: true }, number: { type: String, required: true, trim: true }, country: { type: String, trim: true } }],
      default: [],
    },
    bankAccounts: {
      type: [
        {
          accountName: { type: String, required: true, trim: true },
          bankName: { type: String, trim: true },
          accountNumberEnc: { type: String, required: true },
          ibanEnc: { type: String },
          last4: { type: String, required: true },
          routingType: { type: String, enum: VENDOR_ROUTING_TYPES, default: 'other' },
          routingCode: { type: String, default: '', trim: true },
          currency: { type: String, uppercase: true, trim: true },
          primary: { type: Boolean, default: false },
          addedBy: { type: Schema.Types.ObjectId, ref: 'User' },
          addedAt: { type: Date, default: Date.now },
        },
      ],
      default: [],
    },
    paymentTermsDays: { type: Number, min: 0, max: 365 },
    contacts: {
      type: [
        {
          name: { type: String, required: true, trim: true },
          email: { type: String, trim: true, lowercase: true },
          phone: { type: String, trim: true },
          role: { type: String, trim: true },
          primary: { type: Boolean, default: false },
        },
      ],
      default: [],
    },
    documents: {
      type: [
        {
          kind: { type: String, enum: VENDOR_DOC_KINDS, default: 'other' },
          title: { type: String, required: true, trim: true },
          key: { type: String, required: true },
          originalName: { type: String, required: true },
          mimeType: { type: String, required: true },
          size: { type: Number, required: true },
          expiresOn: { type: Date },
          uploadedBy: { type: Schema.Types.ObjectId, ref: 'User' },
          uploadedAt: { type: Date, default: Date.now },
        },
      ],
      default: [],
    },
  },
  { timestamps: true }
);
schema.index({ taskflowOrganizationId: 1, accountId: 1 }, { unique: true });

export const VendorProfile = mongoose.model<IVendorProfile>('VendorProfile', schema);
