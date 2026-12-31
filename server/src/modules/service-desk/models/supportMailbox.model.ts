import mongoose, { Schema } from 'mongoose';

/**
 * AUT-250: a mailbox that turns emails into tickets. A workspace can have as many as it needs (support@, billing@),
 * each with its own queue. Passwords are stored encrypted and never sent back.
 */
type Server = { host: string; port: number; secure: boolean; user?: string };

export interface ISupportMailbox {
  _id: mongoose.Types.ObjectId;
  taskflowOrganizationId: mongoose.Types.ObjectId;
  name: string;
  address: string;
  displayName?: string;
  imap: Server;
  /** Optional: when set, replies to its tickets are sent from this mailbox. */
  smtp?: Server | null;
  passwordEnc?: string;
  /** AUT-358: 'oauth' signs in with Microsoft 365 or Google; the refresh token is kept encrypted. */
  authType?: 'password' | 'oauth';
  oauthProvider?: 'microsoft' | 'google' | null;
  /** The account that signed in (for a Microsoft shared mailbox, a person with full access to it). */
  oauthAccount?: string | null;
  oauthRefreshEnc?: string;
  /** Empty = the IMAP password. */
  smtpPasswordEnc?: string;
  folder: string;
  intervalMinutes: number;
  defaultQueue: string;
  defaultPriority: 'low' | 'medium' | 'high' | 'urgent';
  acknowledge: boolean;
  active: boolean;
  cursor?: { uidValidity: string; lastUid: number } | null;
  lastCheckAt?: Date | null;
  lastSuccessAt?: Date | null;
  lastError?: string | null;
  failures: number;
  /** Set after repeated failures; saving the mailbox again resumes it. */
  pausedAt?: Date | null;
  createdBy?: mongoose.Types.ObjectId;
  updatedBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const server = { host: { type: String, trim: true }, port: Number, secure: { type: Boolean, default: true }, user: { type: String, trim: true } };

const schema = new Schema<ISupportMailbox>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    name: { type: String, required: true, trim: true },
    address: { type: String, required: true, trim: true, lowercase: true },
    displayName: { type: String, trim: true },
    imap: { type: server, required: true },
    smtp: { type: server, default: null },
    passwordEnc: { type: String, select: false },
    smtpPasswordEnc: { type: String, select: false },
    authType: { type: String, enum: ['password', 'oauth'], default: 'password' },
    oauthProvider: { type: String, enum: ['microsoft', 'google', null], default: null },
    oauthAccount: { type: String, default: null },
    oauthRefreshEnc: { type: String, select: false },
    folder: { type: String, default: 'INBOX' },
    intervalMinutes: { type: Number, default: 1, min: 1, max: 60 },
    defaultQueue: { type: String, default: 'email' },
    defaultPriority: { type: String, enum: ['low', 'medium', 'high', 'urgent'], default: 'medium' },
    acknowledge: { type: Boolean, default: true },
    active: { type: Boolean, default: true },
    cursor: { type: { uidValidity: String, lastUid: Number }, default: null },
    lastCheckAt: Date,
    lastSuccessAt: Date,
    lastError: String,
    failures: { type: Number, default: 0 },
    pausedAt: Date,
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);
// One address is read by one workspace only, so the same mail can't open tickets in two companies.
schema.index({ address: 1 }, { unique: true });

export const SupportMailbox = mongoose.model<ISupportMailbox>('SupportMailbox', schema);

/** Message ids already read from a mailbox, so a message is never imported twice. */
const seen = new Schema(
  {
    mailboxId: { type: Schema.Types.ObjectId, required: true },
    messageId: { type: String, required: true },
    at: { type: Date, default: Date.now, expires: 60 * 60 * 24 * 180 },
  },
  { versionKey: false }
);
seen.index({ mailboxId: 1, messageId: 1 }, { unique: true });
export const SupportMailSeen = mongoose.model('SupportMailSeen', seen);
