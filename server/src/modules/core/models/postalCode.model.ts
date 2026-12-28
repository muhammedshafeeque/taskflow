import mongoose, { Schema } from 'mongoose';

/**
 * A postal code and a place it covers (AUT-260), from the GeoNames file of one country that a platform administrator
 * loaded. Shared by the whole server. One code can cover several places (an Indian PIN covers several post offices),
 * and a place several codes.
 */
export interface IPostalCode {
  countryCode: string;
  /** As the source writes it, upper case, e.g. 679328, SW1A, 10001. */
  code: string;
  /** Upper case with no spaces, for matching what people type. */
  codeKey: string;
  place: string;
  /** Lower case with no accents, for searching by the start of a place name. */
  placeKey: string;
  region?: string;
  /** ISO 3166-2 code of the region when its name matched one for certain, e.g. IN-KL. */
  regionCode?: string;
  /** Second-level area, e.g. the district in India or the county in the US. */
  district?: string;
  subDistrict?: string;
  lat?: number;
  lng?: number;
}

const postalCodeSchema = new Schema<IPostalCode>(
  {
    countryCode: { type: String, required: true, uppercase: true, trim: true },
    code: { type: String, required: true, trim: true },
    codeKey: { type: String, required: true },
    place: { type: String, required: true, trim: true },
    placeKey: { type: String, required: true },
    region: { type: String, trim: true },
    regionCode: { type: String, uppercase: true, trim: true },
    district: { type: String, trim: true },
    subDistrict: { type: String, trim: true },
    lat: { type: Number },
    lng: { type: Number },
  },
  { versionKey: false }
);
postalCodeSchema.index({ countryCode: 1, codeKey: 1 });
postalCodeSchema.index({ countryCode: 1, placeKey: 1 });

export const PostalCode = mongoose.model<IPostalCode>('PostalCode', postalCodeSchema);
