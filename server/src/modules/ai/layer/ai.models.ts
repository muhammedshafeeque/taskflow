import mongoose, { Schema } from 'mongoose';
import type { AiProvider } from '../../../services/ai.service';
import type { MaskedCounts } from './ai.sensitive';

const org = { type: Schema.Types.ObjectId, ref: 'Organization', required: true } as const;

/** AI in one workspace (AUT-111). Without a document, the server's provider is used and there is no token limit. */
export interface IAiSettings {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  enabled: boolean;
  /** null = the one the server is set up with. */
  provider: AiProvider | null;
  /** '' = the usual model of the provider. */
  model: string;
  /** The workspace's own key, encrypted. Belongs to `provider`. */
  apiKeyEnc?: string | null;
  apiKeyLast4?: string | null;
  /** Shown to people next to AI text, e.g. "Processed in the EU". */
  regionNote: string;
  /** Tokens per calendar month (UTC); null = no limit. */
  monthlyTokens: number | null;
  warnPercent: number;
  /** Only what the workspace changed. Ask Atrium's switch is in AskSettings. */
  features: Record<string, { enabled?: boolean; monthlyTokens?: number | null }>;
  /** More field names that are never sent. */
  extraFields: string[];
  /** Keep the (masked) prompt and reply in the activity log. */
  logBodies: boolean;
  keepDays: number;
  /** Warnings already sent, e.g. "2026-12:workspace". */
  warned: string[];
  updatedBy?: mongoose.Types.ObjectId | null;
}
const settingsSchema = new Schema<IAiSettings>(
  {
    taskflowOrganizationId: { ...org, unique: true },
    enabled: { type: Boolean, default: true },
    provider: { type: String, default: null },
    model: { type: String, default: '' },
    apiKeyEnc: { type: String, default: null, select: false },
    apiKeyLast4: { type: String, default: null },
    regionNote: { type: String, default: '' },
    monthlyTokens: { type: Number, default: null },
    warnPercent: { type: Number, default: 80 },
    features: { type: Schema.Types.Mixed, default: {} },
    extraFields: { type: [String], default: [] },
    logBodies: { type: Boolean, default: false },
    keepDays: { type: Number, default: 180 },
    warned: { type: [String], default: [] },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true, minimize: false }
);
export const AiSettings = mongoose.model<IAiSettings>('AiSettings', settingsSchema);

/** Tokens used in a month, per feature and person. Kept apart from the log, so clearing the log frees nothing. */
const usageSchema = new Schema({
  taskflowOrganizationId: org,
  month: { type: String, required: true },
  feature: { type: String, required: true },
  /** null = work nobody signed in for: customers in the portal, automatic triage. */
  userId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  calls: { type: Number, default: 0 },
  tokens: { type: Number, default: 0 },
});
usageSchema.index({ taskflowOrganizationId: 1, month: 1, feature: 1, userId: 1 }, { unique: true });
export const AiUsage = mongoose.model('AiUsage', usageSchema);

export const AI_OUTCOMES = ['accepted', 'edited', 'dismissed'] as const;
export type AiOutcome = (typeof AI_OUTCOMES)[number];

export interface IAiActivity {
  _id: mongoose.Types.ObjectId;
  taskflowOrganizationId: mongoose.Types.ObjectId;
  /** null when `service` did it. */
  userId: mongoose.Types.ObjectId | null;
  /** What used AI when it was not a person in the workspace, e.g. "Ticket triage". */
  service?: string;
  feature: string;
  records: Array<{ type: string; id: string }>;
  /** What the prompt was made from, in words: the "why" shown to people. */
  used: string[];
  provider: string;
  model: string;
  ownKey: boolean;
  tokensIn: number;
  tokensOut: number;
  /** How many private details were held back, by kind. */
  masked: MaskedCounts;
  status: 'running' | 'done' | 'failed';
  error?: string;
  outcome: AiOutcome | null;
  prompt?: string;
  reply?: string;
  createdAt: Date;
  expiresAt: Date;
}
const activitySchema = new Schema<IAiActivity>(
  {
    taskflowOrganizationId: org,
    userId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    service: { type: String },
    feature: { type: String, required: true },
    records: { type: [new Schema({ type: { type: String }, id: String }, { _id: false, id: false })], default: [] },
    used: { type: [String], default: [] },
    provider: { type: String, required: true },
    model: { type: String, required: true },
    ownKey: { type: Boolean, default: false },
    tokensIn: { type: Number, default: 0 },
    tokensOut: { type: Number, default: 0 },
    masked: { type: Schema.Types.Mixed, default: {} },
    status: { type: String, enum: ['running', 'done', 'failed'], default: 'running' },
    error: { type: String },
    outcome: { type: String, enum: [...AI_OUTCOMES, null], default: null },
    prompt: { type: String, select: false },
    reply: { type: String, select: false },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false }, minimize: false }
);
activitySchema.index({ taskflowOrganizationId: 1, createdAt: -1 });
activitySchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const AiActivity = mongoose.model<IAiActivity>('AiActivity', activitySchema);
