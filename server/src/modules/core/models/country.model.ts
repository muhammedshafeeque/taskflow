import mongoose, { Document, Schema } from 'mongoose';
import { standardRowFields, type StandardRowFields } from '../referenceData/standardRow';

export interface ICountry extends Document, StandardRowFields {
  iso2: string;
  iso3?: string;
  numeric?: string;
  name: string;
  /** Names people also use, e.g. UAE, USA, UK (AUT-258). */
  otherNames?: string[];
  /** Continent and part of it, e.g. Asia, Southern Asia. */
  region?: string;
  subregion?: string;
  /** The main currency; currencyCodes has every one in use. */
  currencyCode?: string;
  currencyCodes: string[];
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const countrySchema = new Schema<ICountry>(
  {
    iso2: { type: String, required: true, unique: true, uppercase: true, trim: true, minlength: 2, maxlength: 2 },
    iso3: { type: String, uppercase: true, trim: true, minlength: 3, maxlength: 3, sparse: true },
    name: { type: String, required: true, trim: true },
    numeric: { type: String, trim: true },
    otherNames: { type: [String], default: [] },
    region: { type: String, trim: true },
    subregion: { type: String, trim: true },
    currencyCode: { type: String, uppercase: true, trim: true },
    currencyCodes: { type: [String], default: [] },
    isActive: { type: Boolean, default: true },
    ...standardRowFields,
  },
  { timestamps: true }
);

countrySchema.index({ name: 1 });

export const Country = mongoose.model<ICountry>('Country', countrySchema);
