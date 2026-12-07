import mongoose, { Document, Schema } from 'mongoose';

/**
 * One signed-in browser or app (AUT-76). Each sign-in gets its own session, so signing in on another device
 * no longer ends the first one. The refresh token names the session (`sid`) and its current token id (`jti`);
 * every refresh rotates the jti and pushes `expiresAt` to now + the idle timeout.
 */
export interface IAuthSession extends Document {
  user: mongoose.Types.ObjectId;
  userType: 'taskflow' | 'customer';
  /** Id of the refresh token that may be used next. */
  jti: string;
  /** The token it replaced, still accepted until `prevJtiUntil` (two tabs refreshing at the same moment). */
  prevJti?: string | null;
  prevJtiUntil?: Date | null;
  lastActiveAt: Date;
  /** No refresh after this: the session was idle for longer than the configured timeout. */
  expiresAt: Date;
  revokedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IAuthSession>(
  {
    user: { type: Schema.Types.ObjectId, required: true, index: true },
    userType: { type: String, enum: ['taskflow', 'customer'], required: true },
    jti: { type: String, required: true },
    prevJti: { type: String, default: null },
    prevJtiUntil: { type: Date, default: null },
    lastActiveAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
    revokedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

// Ended sessions are removed a week after they expire.
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 7 * 24 * 3600 });

export const AuthSession = mongoose.model<IAuthSession>('AuthSession', schema);
