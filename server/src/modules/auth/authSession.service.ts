/**
 * Sign-in sessions (AUT-76): kept alive while used, ended after the configured idle time (Core → Preferences,
 * "Sign out after inactivity", 24 hours by default), on sign-out, and when the password is reset.
 */
import crypto from 'crypto';
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { signInPolicyFor } from '../platformSettings/platformSettings.service';
import { AuthSession } from './authSession.model';
import { markSessionsEnded } from './sessionLiveness';

/** How long a rotated-out refresh token still works, for tabs that refreshed at the same moment. */
export const REFRESH_GRACE_MS = 2 * 60 * 1000;

export const newJti = () => crypto.randomBytes(16).toString('hex');

/** The shortest idle timeout among the workspaces the person is in (AUT-191). */
export async function sessionIdleMs(userId?: string): Promise<number> {
  const { sessionIdleHours } = await signInPolicyFor(String(userId ?? ''));
  return sessionIdleHours * 3600 * 1000;
}

const oid = (id: string) => new mongoose.Types.ObjectId(id);

/** Start a session for a new sign-in. */
export async function createSession(
  userId: string,
  userType: 'taskflow' | 'customer'
): Promise<{ sid: string; jti: string }> {
  const now = new Date();
  const jti = newJti();
  const doc = await AuthSession.create({
    user: oid(userId),
    userType,
    jti,
    lastActiveAt: now,
    expiresAt: new Date(now.getTime() + (await sessionIdleMs(userType === 'taskflow' ? userId : undefined))),
  });
  return { sid: String(doc._id), jti };
}

const ended = () => new ApiError(401, 'Your session has ended. Please sign in again.');

/**
 * Use a refresh token: it must be the session's current one (or the one just replaced, within the grace
 * period), and the session must be live. Returns the next token id; the old one stops working after the grace.
 */
export async function rotateSession(sid: string, userId: string, presentedJti: string | undefined): Promise<{ sid: string; jti: string }> {
  if (!mongoose.Types.ObjectId.isValid(sid) || !presentedJti) throw ended();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const s = await AuthSession.findById(sid).lean();
    const now = new Date();
    if (!s || String(s.user) !== userId || s.revokedAt || s.expiresAt <= now) throw ended();
    const current = s.jti === presentedJti;
    const justReplaced = s.prevJti === presentedJti && s.prevJtiUntil != null && s.prevJtiUntil > now;
    if (!current && !justReplaced) throw ended();
    const jti = newJti();
    // Only if nobody rotated it in between; otherwise read it again.
    const res = await AuthSession.updateOne(
      { _id: s._id, jti: s.jti, revokedAt: null },
      {
        $set: {
          jti,
          prevJti: s.jti,
          prevJtiUntil: new Date(now.getTime() + REFRESH_GRACE_MS),
          lastActiveAt: now,
          expiresAt: new Date(now.getTime() + (await sessionIdleMs(s.userType === 'customer' ? undefined : userId))),
        },
      }
    );
    if (res.modifiedCount === 1) return { sid, jti };
  }
  throw new ApiError(409, 'Please try again');
}

/** New tokens for a session the user is signed in with (switching workspace); a new session if it has ended. */
export async function continueSession(
  sid: string | undefined,
  userId: string,
  userType: 'taskflow' | 'customer'
): Promise<{ sid: string; jti: string }> {
  if (sid && mongoose.Types.ObjectId.isValid(sid)) {
    const s = await AuthSession.findOne({ _id: oid(sid), user: oid(userId), revokedAt: null, expiresAt: { $gt: new Date() } }).lean();
    if (s) return rotateSession(sid, userId, s.jti);
  }
  return createSession(userId, userType);
}

/** Sign out one session. Unknown or ended sessions are ignored. */
export async function revokeSession(sid: string): Promise<void> {
  if (!mongoose.Types.ObjectId.isValid(sid)) return;
  await AuthSession.updateOne({ _id: oid(sid), revokedAt: null }, { $set: { revokedAt: new Date() } });
  // Its access token stops working now, not when it expires (AUT-319).
  markSessionsEnded([sid]);
}

/** Sign out every session of a user, e.g. after a password reset. */
export async function revokeAllSessions(userId: string, exceptSid?: string): Promise<number> {
  if (!mongoose.Types.ObjectId.isValid(userId)) return 0;
  const filter: Record<string, unknown> = { user: oid(userId), revokedAt: null };
  if (exceptSid && mongoose.Types.ObjectId.isValid(exceptSid)) filter._id = { $ne: oid(exceptSid) };
  const ending = (await AuthSession.find(filter).select('_id').lean()).map((x) => String(x._id));
  const res = await AuthSession.updateMany(filter, { $set: { revokedAt: new Date() } });
  // Their access tokens stop working now, not when they expire (AUT-319).
  markSessionsEnded(ending);
  return res.modifiedCount;
}
