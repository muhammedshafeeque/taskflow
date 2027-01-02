import mongoose, { Schema } from 'mongoose';
import type { HolidayType } from '../referenceData/holidayRules';

/**
 * One public holiday of a country, or of one of its states, on one day (AUT-417). Shared by the whole server and kept
 * by a platform administrator on Core → Standard lists → Public holidays. HR → Holidays → Import reads these rows.
 */
export interface IPublicHoliday {
  _id: mongoose.Types.ObjectId;
  /** ISO 3166-1 alpha-2, e.g. IN */
  country: string;
  /** The part after the dash of an ISO 3166-2 code (KL for IN-KL), or "" for the whole country. */
  state: string;
  year: number;
  /** YYYY-MM-DD */
  date: string;
  name: string;
  type: HolidayType;
  /** A day off given because the holiday fell on a weekend. */
  substitute: boolean;
  /** Stable id HR imports remember, so a second import finds the holiday even after it is renamed or moved. */
  sourceKey: string;
  /** Where the row came from: copied from the built-in rules, an uploaded file, or added by hand. */
  origin: 'rules' | 'file' | 'manual';
  updatedBy?: string | null;
  createdAt?: Date;
  updatedAt?: Date;
}

const schema = new Schema<IPublicHoliday>(
  {
    country: { type: String, required: true, uppercase: true, trim: true, minlength: 2, maxlength: 2 },
    state: { type: String, default: '', uppercase: true, trim: true, maxlength: 10 },
    year: { type: Number, required: true },
    date: { type: String, required: true, match: /^\d{4}-\d\d-\d\d$/ },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    type: { type: String, enum: ['public', 'bank', 'optional', 'observance'], default: 'public' },
    substitute: { type: Boolean, default: false },
    sourceKey: { type: String, required: true, unique: true },
    origin: { type: String, enum: ['rules', 'file', 'manual'], required: true },
    updatedBy: { type: String, default: null },
  },
  { timestamps: true, collection: 'public_holidays' },
);
schema.index({ country: 1, state: 1, year: 1, date: 1 });

export const PublicHoliday = mongoose.model<IPublicHoliday>('PublicHoliday', schema);
