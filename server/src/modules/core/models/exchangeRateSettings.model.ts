import mongoose, { Schema } from 'mongoose';

export const FX_PROVIDERS = ['open_er_api', 'frankfurter', 'exchangerate_api', 'openexchangerates'] as const;
export type FxProvider = (typeof FX_PROVIDERS)[number];

/** How a workspace keeps its exchange rates up to date (AUT-194). */
export interface IExchangeRateSettings {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  autoSync: boolean;
  provider: FxProvider;
  /** Encrypted; never sent back to the browser. */
  apiKeyEnc?: string | null;
  /** Hour of the day, in the company's time zone, after which the daily sync runs. */
  syncHour: number;
  /** Currencies whose rate is set by hand and never overwritten by a sync. */
  lockedCodes: string[];
  /** A rate older than this many days is shown as out of date. */
  staleAfterDays: number;
  lastSyncAt?: Date | null;
  /** The company-time date of the last automatic sync, so it runs once a day. */
  lastSyncDay?: string | null;
  lastSyncError?: string | null;
  updatedBy?: mongoose.Types.ObjectId;
}

const schema = new Schema<IExchangeRateSettings>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true },
    autoSync: { type: Boolean, default: false },
    provider: { type: String, enum: FX_PROVIDERS, default: 'open_er_api' },
    apiKeyEnc: { type: String, default: null },
    syncHour: { type: Number, default: 6, min: 0, max: 23 },
    lockedCodes: { type: [String], default: [] },
    staleAfterDays: { type: Number, default: 7, min: 1, max: 365 },
    lastSyncAt: { type: Date, default: null },
    lastSyncDay: { type: String, default: null },
    lastSyncError: { type: String, default: null },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

export const ExchangeRateSettings = mongoose.model<IExchangeRateSettings>('ExchangeRateSettings', schema);
