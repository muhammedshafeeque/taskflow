import mongoose, { Document, Schema } from 'mongoose';
import { standardRowFields, type StandardRowFields } from '../referenceData/standardRow';

export interface ICurrency extends Document, StandardRowFields {
  code: string;
  /** ISO 4217 number, e.g. 356 for INR. */
  numeric?: string;
  name: string;
  symbol: string;
  decimalDigits: number;
  countries: string[];
  /** Two-letter codes of the countries that use it now (AUT-257). */
  countryCodes?: string[];
  narrowSymbol?: string;
  /** An ISO fund or unit of account rather than money people pay with. */
  fund?: boolean;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const currencySchema = new Schema<ICurrency>(
  {
    code: { type: String, required: true, unique: true, uppercase: true, trim: true },
    name: { type: String, required: true, trim: true },
    symbol: { type: String, required: true, trim: true },
    decimalDigits: { type: Number, required: true, default: 2, min: 0 },
    countries: { type: [String], default: [] },
    countryCodes: { type: [String], default: undefined },
    numeric: { type: String, trim: true },
    narrowSymbol: { type: String, trim: true },
    fund: { type: Boolean },
    isActive: { type: Boolean, default: true },
    ...standardRowFields,
  },
  { timestamps: true }
);

export const Currency = mongoose.model<ICurrency>('Currency', currencySchema);
