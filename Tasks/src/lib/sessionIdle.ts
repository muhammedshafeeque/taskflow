/**
 * Sign out after inactivity (AUT-76). Use of the app in any tab counts: the time of the last click, key press,
 * scroll or touch is kept in localStorage, so a tab left open in the background doesn't sign out someone who
 * is busy in another tab, and background refreshes never keep an unattended session alive.
 * The server enforces the same timeout on its side when the app is closed.
 */
/** Sign out after this many minutes without activity, as last told by the server. */
export const SESSION_IDLE_STORAGE_KEY = 'pm_session_idle_minutes';
/** Last time someone used the app in any tab (ms since epoch). */
export const LAST_ACTIVITY_STORAGE_KEY = 'pm_last_activity';

/** Used until the server has said otherwise. */
export const DEFAULT_SESSION_IDLE_MINUTES = 24 * 60;
/** Activity is written at most this often. */
const WRITE_EVERY_MS = 30_000;

export function sessionIdleMinutes(storage: Pick<Storage, 'getItem'> = localStorage): number {
  const n = Number(storage.getItem(SESSION_IDLE_STORAGE_KEY));
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_SESSION_IDLE_MINUTES;
}

export function lastActivity(storage: Pick<Storage, 'getItem'> = localStorage): number | null {
  const n = Number(storage.getItem(LAST_ACTIVITY_STORAGE_KEY));
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** True when nobody has used the app for longer than the idle timeout. Unknown activity never expires. */
export function isIdleExpired(last: number | null, idleMinutes: number, now = Date.now()): boolean {
  return last !== null && now - last > idleMinutes * 60_000;
}

/** Record activity now (throttled, unless `force`). */
export function markActivity(force = false, storage: Pick<Storage, 'getItem' | 'setItem'> = localStorage, now = Date.now()): void {
  try {
    const last = lastActivity(storage);
    if (force || last === null || now - last >= WRITE_EVERY_MS) storage.setItem(LAST_ACTIVITY_STORAGE_KEY, String(now));
  } catch {
    /* storage blocked: the server-side timeout still applies */
  }
}

/** DOM events that count as someone using the app. */
export const ACTIVITY_EVENTS = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const;
