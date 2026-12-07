import crypto from 'crypto';
import { env } from '../../config/env';

/**
 * Signed, short-lived links to stored files (AUT-82).
 *
 * Stored content keeps plain `/api/uploads/<key>` paths. Every JSON response (and socket push) signs them on the way
 * out: the endpoint that produced the response has already decided this caller may see the record, so the caller may
 * open the files it mentions. GET /api/uploads/:key serves only a valid signature. A link copied out of the app stops
 * working after a few hours, and a signed-in user cannot open a file they were never shown.
 *
 * Incoming JSON bodies have signatures stripped, so a saved description or comment never stores a link that expires.
 * They must also carry an authentic signature, expired up to a week ago at most (a tab left open over a weekend).
 * Otherwise anyone who once saw a key could paste the bare path, or a link forwarded long ago, into an endpoint that
 * echoes it and get a fresh signed link back.
 */

/** A link is valid for at least this long after it was handed out… */
export const UPLOAD_LINK_TTL_MS = 6 * 60 * 60 * 1000;
/** …and expiry is rounded up to the hour, so the same file keeps the same URL for an hour (browser cache). */
const BUCKET_MS = 60 * 60 * 1000;
/** How long after expiry a link is still accepted in a request body (it is re-signed on the way out). */
export const UPLOAD_LINK_RESUBMIT_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

/** `/api/uploads/<key>` with any signature we added. Keys are timestamps, hex, `-`, `.` and %-escapes. */
const UPLOAD_PATH = /\/api\/uploads\/(?!(?:session|large)(?![A-Za-z0-9._~%-]))([A-Za-z0-9._~%-]+)(?:\?e=(\d+)(?:&|&amp;)s=([A-Za-z0-9_-]+))?/g;

/** A key derived from the JWT secret, so these signatures can never be confused with any token. */
function linkSecret(): Buffer {
  return crypto.createHmac('sha256', env.jwtSecret).update('upload-link').digest();
}

function decodeKey(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

export function uploadSignature(key: string, expiresSec: number): string {
  return crypto.createHmac('sha256', linkSecret()).update(`${key}\n${expiresSec}`).digest('base64url').slice(0, 32);
}

/** Expiry (unix seconds) for a link handed out at `now`. */
export function uploadLinkExpiry(now = Date.now()): number {
  return Math.ceil((now + UPLOAD_LINK_TTL_MS) / BUCKET_MS) * (BUCKET_MS / 1000);
}

/** True when `sig` signs `key` and `expires` has not passed. */
export function verifyUploadSignature(key: string, expires: unknown, sig: unknown, now = Date.now()): boolean {
  const exp = Number(expires);
  if (!Number.isInteger(exp) || exp * 1000 < now || typeof sig !== 'string' || !sig) return false;
  const expected = Buffer.from(uploadSignature(key, exp));
  const given = Buffer.from(sig);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

/** Signs every upload path in a string (replacing any older signature). */
export function signUploadLinksInText(text: string, now = Date.now()): string {
  if (!text.includes('/api/uploads/')) return text;
  const exp = uploadLinkExpiry(now);
  return text.replace(UPLOAD_PATH, (whole, segment: string) => {
    const key = decodeKey(segment);
    if (!key) return whole;
    return `/api/uploads/${segment}?e=${exp}&s=${uploadSignature(key, exp)}`;
  });
}

/** Removes our signatures, leaving plain `/api/uploads/<key>` paths. */
export function stripUploadLinksInText(text: string): string {
  if (!text.includes('/api/uploads/')) return text;
  return text.replace(UPLOAD_PATH, (_whole, segment: string) => `/api/uploads/${segment}`);
}

/** The first upload path in the text without an authentic signature from the last week, or null. */
function unsignedUploadLinkIn(text: string, now: number): string | null {
  if (!text.includes('/api/uploads/')) return null;
  for (const m of text.matchAll(UPLOAD_PATH)) {
    const [whole, segment, exp, sig] = m;
    const key = decodeKey(segment);
    if (!key || !verifyUploadSignature(key, exp, sig, now - UPLOAD_LINK_RESUBMIT_GRACE_MS)) return whole;
  }
  return null;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (!v || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * Applies `fn` to every string in a JSON-like value. Only plain objects and arrays are walked; anything else
 * (Dates, ObjectIds, Buffers) is left alone, and Mongoose documents are converted the way res.json would.
 */
function mapStrings(value: unknown, fn: (s: string) => string, depth = 0): unknown {
  if (typeof value === 'string') return fn(value);
  if (depth > 64 || !value || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((v) => {
      const n = mapStrings(v, fn, depth + 1);
      if (n !== v) changed = true;
      return n;
    });
    return changed ? out : value;
  }
  if (!isPlainObject(value)) {
    // A Mongoose document: walk what res.json would send. Dates, ObjectIds, Buffers… stay as they are.
    const toJSON = (value as { toJSON?: () => unknown }).toJSON;
    if ('$__' in value && typeof toJSON === 'function') return mapStrings(toJSON.call(value), fn, depth + 1);
    return value;
  }
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    const n = mapStrings(v, fn, depth + 1);
    if (n !== v) changed = true;
    out[k] = n;
  }
  return changed ? out : value;
}

export function signUploadLinks<T>(value: T, now = Date.now()): T {
  return mapStrings(value, (s) => signUploadLinksInText(s, now)) as T;
}

export function stripUploadLinks<T>(value: T): T {
  return mapStrings(value, stripUploadLinksInText) as T;
}

/** The first upload link in a request body that this server did not sign (or that expired over a week ago), or null. */
export function findUnsignedUploadLink(value: unknown, now = Date.now()): string | null {
  let found: string | null = null;
  mapStrings(value, (str) => {
    if (!found) found = unsignedUploadLinkIn(str, now);
    return str;
  });
  return found;
}
