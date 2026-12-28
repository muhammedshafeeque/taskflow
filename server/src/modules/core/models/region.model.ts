import mongoose, { Document, Schema } from 'mongoose';
import { standardRowFields, type StandardRowFields } from '../referenceData/standardRow';

/** A state, province, emirate or other first-level region of a country (AUT-259), shared by the whole server. */
export interface IRegion extends Document, StandardRowFields {
  countryCode: string;
  /** ISO 3166-2 code, e.g. IN-KL. */
  code: string;
  name: string;
  otherNames: string[];
  type: string;
  /** India only: the GST state number, the first two digits of a GSTIN. */
  gstStateCode?: string;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const regionSchema = new Schema<IRegion>(
  {
    countryCode: { type: String, required: true, uppercase: true, trim: true, minlength: 2, maxlength: 2 },
    code: { type: String, required: true, unique: true, uppercase: true, trim: true },
    name: { type: String, required: true, trim: true },
    otherNames: { type: [String], default: [] },
    type: { type: String, trim: true, default: 'region' },
    gstStateCode: { type: String, trim: true },
    isActive: { type: Boolean, default: true },
    ...standardRowFields,
  },
  { timestamps: true }
);
regionSchema.index({ countryCode: 1, name: 1 });

export const Region = mongoose.model<IRegion>('Region', regionSchema);
