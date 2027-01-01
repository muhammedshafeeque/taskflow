import type { BookmarkPin } from './api';

/** Where the Projects page kept stars before they became pins (AUT-391): this browser only, every workspace mixed. */
export const OLD_STAR_KEY = 'atrium.projects.starred';

/**
 * Move the old browser-only project stars into pins of the active workspace, once. The server pins only
 * projects the person can open there, so stars from another workspace or of deleted projects are dropped.
 * The old key is removed afterwards. Returns how many were pinned.
 */
export async function importProjectStars(pin: (p: BookmarkPin) => Promise<{ ok: boolean }>): Promise<number> {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(OLD_STAR_KEY);
  } catch {
    return 0;
  }
  if (raw == null) return 0;
  let ids: unknown = [];
  try {
    ids = JSON.parse(raw);
  } catch {
    ids = [];
  }
  const valid = Array.isArray(ids) ? [...new Set(ids.filter((x): x is string => typeof x === 'string' && /^[a-f0-9]{24}$/.test(x)))] : [];
  let pinned = 0;
  for (const id of valid) {
    const res = await pin({ kind: 'record', recordType: 'project', recordId: id }).catch(() => ({ ok: false }));
    if (res.ok) pinned += 1;
  }
  try {
    localStorage.removeItem(OLD_STAR_KEY);
  } catch {
    /* nothing more to do */
  }
  return pinned;
}
