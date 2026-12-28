import mongoose, { Document, Schema } from 'mongoose';

export interface ICoreCompanySettings extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  companyName: string;
  legalName?: string;
  logoUrl?: string;
  address?: string;
  city?: string;
  /** PIN, ZIP or postal code; suggests the city and state where the country's codes are loaded (AUT-260). */
  postalCode?: string;
  /** State or region as typed, and its ISO 3166-2 code when known (AUT-259). */
  state?: string;
  stateCode?: string;
  country?: string;
  /** Two-letter country code beside the name (AUT-258). */
  countryCode?: string;
  taxId?: string;
  website?: string;
  baseCurrencyCode: string;
  timezone?: string;
  hoursPerDay?: number;
  /** AUT-247: the company brand customers see in emails and the portal. */
  brandColor?: string;
  emailFooter?: string;
  supportEmail?: string;
  notes?: string;
  /** Workspace defaults for dates, numbers, the week and the language (AUT-195). */
  regional?: { dateFormat?: string; numberFormat?: string; weekStart?: number; language?: string };
  createdAt: Date;
  updatedAt: Date;
}

const coreCompanySettingsSchema = new Schema<ICoreCompanySettings>(
  {
    taskflowOrganizationId: {
      type: Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      unique: true,
      index: true,
    },
    companyName: { type: String, required: true, trim: true },
    legalName: { type: String, trim: true },
    logoUrl: { type: String, trim: true },
    address: { type: String, trim: true },
    city: { type: String, trim: true },
    postalCode: { type: String, trim: true },
    state: { type: String, trim: true },
    stateCode: { type: String, uppercase: true, trim: true },
    country: { type: String, trim: true },
    countryCode: { type: String, uppercase: true, trim: true },
    taxId: { type: String, trim: true },
    website: { type: String, trim: true },
    baseCurrencyCode: { type: String, default: 'USD', uppercase: true, trim: true },
    timezone: { type: String, trim: true },
    /** Hours in a working day: what "1d" means in work logs and estimates (AUT-244). Unset: from HR's weekly hours. */
    hoursPerDay: { type: Number, min: 1, max: 24 },
    /** AUT-247: accent colour (#rrggbb), email footer and support address customers see. Unset: the product's. */
    brandColor: { type: String, trim: true },
    emailFooter: { type: String, trim: true, maxlength: 500 },
    supportEmail: { type: String, trim: true, lowercase: true },
    notes: { type: String },
    regional: {
      type: new Schema({ dateFormat: String, numberFormat: String, weekStart: Number, language: String }, { _id: false }),
      default: undefined,
    },
  },
  { timestamps: true }
);

export const CoreCompanySettings = mongoose.model<ICoreCompanySettings>(
  'CoreCompanySettings',
  coreCompanySettingsSchema
);
