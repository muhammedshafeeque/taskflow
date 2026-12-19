import type { NextFunction, Request, Response } from 'express';
import { ApiError } from '../../utils/ApiError';
import type { AiActor } from './layer/ai.layer';

/** Simple per-user limiter so one person can't run up the AI bill. */
const hits = new Map<string, number[]>();
const PER_MINUTE = Math.max(1, Number(process.env.AI_REQUESTS_PER_MINUTE) || 12);

export function rateLimit(req: Request, _res: Response, next: NextFunction) {
  const key = (req as Request & { user?: { id: string } }).user?.id ?? req.ip ?? 'anon';
  const now = Date.now();
  const recent = (hits.get(key) ?? []).filter((t) => now - t < 60_000);
  if (recent.length >= PER_MINUTE) {
    next(new ApiError(429, 'Too many AI requests — wait a minute and try again.'));
    return;
  }
  recent.push(now);
  hits.set(key, recent);
  next();
}

/** The person asking, in the workspace they are in. */
export function aiActor(req: Request): AiActor {
  if (!req.activeOrganizationId) throw new ApiError(400, 'Choose a workspace first');
  return { userId: req.user!.id, permissions: req.user!.permissions ?? [], orgId: req.activeOrganizationId };
}
