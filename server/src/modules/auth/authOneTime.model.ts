import crypto from 'crypto';
import mongoose, { Schema } from 'mongoose';

/**
 * Short-lived sign-in state kept in MongoDB, so any API server can finish a sign-in another one started and a
 * restart in the middle of one doesn't lose it (AUT-315): the one-time code the browser swaps for its session after
 * Google or Microsoft sign-in, the Microsoft `state`, and the IDE sign-in session. Keys are stored as SHA-256 hashes,
 * each record is taken once with findOneAndDelete, and MongoDB removes expired ones (TTL index).
 */
export type OneTimeKind = 'oauth_code' | 'microsoft_state' | 'ide_session' | 'saml_cache' | 'mailbox_oauth_state' | 'mail_account_oauth_state' | 'signin_connect_state' | 'signin_link_pending' | 'signin_link_email';

export interface IAuthOneTime {
  kind: OneTimeKind;
  /** SHA-256 of the code, state or session id. */
  key: string;
  /** IDE sessions: SHA-256 of the code the IDE exchanges, once the user approves. */
  codeKey?: string | null;
  data: Record<string, unknown>;
  expiresAt: Date;
}

const schema = new Schema<IAuthOneTime>(
  {
    kind: { type: String, enum: ['oauth_code', 'microsoft_state', 'ide_session', 'saml_cache', 'mailbox_oauth_state', 'mail_account_oauth_state', 'signin_connect_state', 'signin_link_pending', 'signin_link_email'], required: true },
    key: { type: String, required: true },
    codeKey: { type: String, default: null },
    data: { type: Schema.Types.Mixed, default: {} },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: false, minimize: false }
);
schema.index({ kind: 1, key: 1 }, { unique: true });
schema.index({ kind: 1, codeKey: 1 }, { partialFilterExpression: { codeKey: { $type: 'string' } } });
// MongoDB deletes each record once its time has passed; reads also check expiresAt, since the TTL job runs about once a minute.
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const AuthOneTime = mongoose.model<IAuthOneTime>('AuthOneTime', schema, 'auth_one_time');

export const hashKey = (value: string) => crypto.createHash('sha256').update(String(value)).digest('hex');

/** Saves a record under a key, for `ttlMs`. */
export async function putOneTime(kind: OneTimeKind, key: string, data: Record<string, unknown>, ttlMs: number): Promise<void> {
  await AuthOneTime.create({ kind, key: hashKey(key), data, expiresAt: new Date(Date.now() + ttlMs) });
}

/** Takes a record once: whoever calls first gets it, every later call (on any server) gets null. Expired ones are null. */
export async function takeOneTime(kind: OneTimeKind, key: string): Promise<Record<string, unknown> | null> {
  if (!key) return null;
  const doc = await AuthOneTime.findOneAndDelete({ kind, key: hashKey(key), expiresAt: { $gt: new Date() } }).lean();
  return doc ? (doc.data as Record<string, unknown>) : null;
}
