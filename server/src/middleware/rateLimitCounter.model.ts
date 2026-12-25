import mongoose, { Schema } from 'mongoose';

/**
 * One fixed-window counter shared by every API instance (AUT-172): sign-in limits and two-factor attempt
 * caps. Documents remove themselves a minute after their window ends.
 */
export interface IRateLimitCounter {
  _id: string;
  count: number;
  resetAt: Date;
}

const schema = new Schema<IRateLimitCounter>(
  {
    _id: { type: String, required: true },
    count: { type: Number, required: true, default: 0 },
    resetAt: { type: Date, required: true },
  },
  { versionKey: false }
);
schema.index({ resetAt: 1 }, { expireAfterSeconds: 60 });

export const RateLimitCounter = mongoose.model<IRateLimitCounter>('RateLimitCounter', schema);
