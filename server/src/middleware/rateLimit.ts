import { createHash } from 'crypto';
import mongoose from 'mongoose';
import type { NextFunction, Request, Response } from 'express';
import { RateLimitCounter } from './rateLimitCounter.model';

/**
 * Fixed-window limiter. Limits marked `shared` (sign-in and token endpoints) count in MongoDB, so every API
 * instance sees the same numbers (AUT-172); the rest count in this process's memory. If the database can't be
 * reached, shared limits fall back to memory rather than refusing everyone.
 *
 * Limits are configurable: RATE_LIMIT_<NAME>=<max>/<windowSeconds>, e.g. RATE_LIMIT_AUTH=10/60.
 */
type Bucket = { count: number; resetAt: number };

const memoryBuckets = new Map<string, Bucket>();
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of memoryBuckets) if (b.resetAt <= now) memoryBuckets.delete(k);
}, 30_000).unref();

function hitMemory(key: string, windowMs: number): Bucket {
  const now = Date.now();
  let b = memoryBuckets.get(key);
  if (!b || b.resetAt <= now) {
    b = { count: 0, resetAt: now + windowMs };
    memoryBuckets.set(key, b);
  }
  b.count++;
  return { ...b };
}

async function hitShared(key: string, windowMs: number): Promise<Bucket> {
  const now = new Date();
  const fresh = new Date(now.getTime() + windowMs);
  const live = { $gt: ['$resetAt', now] };
  const update = [
    {
      $set: {
        count: { $cond: [live, { $add: ['$count', 1] }, 1] },
        resetAt: { $cond: [live, '$resetAt', fresh] },
      },
    },
  ];
  for (let attempt = 0; ; attempt++) {
    try {
      const doc = await RateLimitCounter.findOneAndUpdate({ _id: key }, update, { upsert: true, new: true }).lean();
      return { count: doc!.count, resetAt: new Date(doc!.resetAt).getTime() };
    } catch (err) {
      // Two first hits at once: one insert wins, the other retries as an update.
      if ((err as { code?: number }).code === 11000 && attempt < 2) continue;
      throw err;
    }
  }
}

/**
 * Count one hit on `key` in a window of `windowMs`, shared across instances when the database is connected.
 * Returns the count so far in this window and when the window ends.
 */
export async function hitCounter(key: string, windowMs: number, opts: { shared?: boolean } = {}): Promise<Bucket> {
  const shared = opts.shared !== false;
  if (shared && mongoose.connection.readyState === 1) {
    try {
      return await hitShared(key, windowMs);
    } catch (err) {
      console.warn('[rateLimit] shared counter failed, counting in memory', (err as Error)?.message);
    }
  }
  return hitMemory(key, windowMs);
}

/** Use up a counter's window at once, e.g. a two-factor challenge that was answered (AUT-172). */
export async function exhaustCounter(key: string, windowMs: number, max: number): Promise<void> {
  if (mongoose.connection.readyState === 1) {
    try {
      await RateLimitCounter.updateOne(
        { _id: key },
        { $set: { count: max + 1 }, $setOnInsert: { resetAt: new Date(Date.now() + windowMs) } },
        { upsert: true }
      );
      return;
    } catch {
      /* fall through to memory */
    }
  }
  memoryBuckets.set(key, { count: max + 1, resetAt: Date.now() + windowMs });
}

export function rateLimit(
  name: string,
  defaults: { max: number; windowSec: number },
  keyFn?: (req: Request) => string,
  opts: { shared?: boolean } = {}
) {
  const raw = process.env[`RATE_LIMIT_${name.toUpperCase()}`]?.trim();
  const [maxStr, winStr] = raw ? raw.split('/') : [];
  const max = Number(maxStr) || defaults.max;
  const windowMs = (Number(winStr) || defaults.windowSec) * 1000;

  return (req: Request, res: Response, next: NextFunction): void => {
    if (process.env.RATE_LIMIT_DISABLED === 'true') return next();
    const key = `rl:${name}:${keyFn ? keyFn(req) : ''}|${req.ip ?? 'unknown'}`;
    hitCounter(key, windowMs, { shared: opts.shared === true })
      .then((b) => {
        const now = Date.now();
        res.setHeader('RateLimit-Limit', String(max));
        res.setHeader('RateLimit-Remaining', String(Math.max(0, max - b.count)));
        if (b.count > max) {
          res.setHeader('Retry-After', String(Math.max(1, Math.ceil((b.resetAt - now) / 1000))));
          res.status(429).json({ success: false, message: 'Too many requests — please wait and try again.' });
          return;
        }
        next();
      })
      .catch(next);
  };
}

/** Login, signup, password reset — keyed by IP + submitted email. */
export const authLimiter = rateLimit(
  'auth',
  { max: 10, windowSec: 60 },
  (req) => String((req.body as { email?: unknown } | undefined)?.email ?? '').toLowerCase(),
  { shared: true }
);
/**
 * Token refresh (AUT-76): keyed by the refresh token, so people behind one office IP or proxy don't share a
 * budget; generous, since every open tab refreshes about once an hour.
 */
export const refreshLimiter = rateLimit('auth_refresh', { max: 30, windowSec: 60 }, (req) => {
  const token = String((req.body as { refreshToken?: unknown } | undefined)?.refreshToken ?? '');
  return token ? createHash('sha256').update(token).digest('hex').slice(0, 32) : '';
}, { shared: true });
/** Unauthenticated public pages (e-signature links, status pages). */
export const publicLimiter = rateLimit('public', { max: 60, windowSec: 60 });
/** Discovery reports from inventory agents (AUT-210), keyed per key prefix. */
export const discoveryLimiter = rateLimit('discovery', { max: 300, windowSec: 60 }, (req) => String(req.headers['x-discovery-key'] ?? '').slice(0, 12));
/** Telemetry ingest — generous, but stops a runaway client. */
export const ingestLimiter = rateLimit('ingest', { max: 1200, windowSec: 60 }, (req) => String(req.headers['x-monitor-key'] ?? ''));
/** WhatsApp PA internal API — slows internal-key brute-force; keyed per caller (chat) so one busy chat can't starve others. */
export const paIngestLimiter = rateLimit('pa_ingest', { max: 600, windowSec: 60 }, (req) =>
  `${String(req.headers['x-atrium-internal-key'] ?? '').slice(0, 16)}:${String(req.headers['x-pa-chat-id'] ?? '')}`
);
