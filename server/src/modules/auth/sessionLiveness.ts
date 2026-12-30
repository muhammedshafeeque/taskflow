/**
 * Is the sign-in session behind an access token still live (AUT-319)? Signing out, a password reset and the other
 * events that end sessions only marked the session; the access token kept working until it expired (1 hour). Every
 * request with a session id is now checked against its session.
 *
 * The answer is cached in this process for a few seconds, so a busy page doesn't read the session on each call. A
 * session ended on this server is marked at once; one ended on another server is seen within LIVE_CACHE_MS.
 */
import mongoose from 'mongoose';
import { AuthSession } from './authSession.model';

export const LIVE_CACHE_MS = 15_000;
const MAX_ENTRIES = 50_000;

type Entry = { live: boolean; user: string; until: number };
const cache = new Map<string, Entry>();

function remember(sid: string, entry: Entry) {
  if (cache.size >= MAX_ENTRIES) cache.clear();
  cache.set(sid, entry);
}

/** True when the session exists, belongs to the user, isn't ended and hasn't run out. */
export async function isSessionLive(sid: string, userId: string, now = Date.now()): Promise<boolean> {
  if (!mongoose.Types.ObjectId.isValid(sid)) return false;
  const hit = cache.get(sid);
  if (hit && hit.until > now) return hit.live && hit.user === userId;
  const s = await AuthSession.findById(sid).select('user revokedAt expiresAt').lean();
  const live = Boolean(s && !s.revokedAt && new Date(s.expiresAt).getTime() > now);
  const user = s ? String(s.user) : '';
  // An ended session stays ended: no need to read it again while its tokens could still be presented.
  remember(sid, { live, user, until: live ? Math.min(now + LIVE_CACHE_MS, new Date(s!.expiresAt).getTime()) : now + 2 * 3600 * 1000 });
  return live && user === userId;
}

/** Sessions just ended on this server: refused here at once, without waiting for the cache. */
export function markSessionsEnded(sids: string[]) {
  const until = Date.now() + 2 * 3600 * 1000;
  for (const sid of sids) remember(String(sid), { live: false, user: '', until });
}

/** For tests. */
export function clearSessionLivenessCache() {
  cache.clear();
}
