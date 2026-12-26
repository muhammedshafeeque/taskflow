/**
 * AUT-178: the request behind the work in hand, so security events can record the IP, browser and session without
 * every function passing them along.
 */
import { AsyncLocalStorage } from 'async_hooks';
import type { NextFunction, Request, Response } from 'express';

const store = new AsyncLocalStorage<{ req: Request }>();

export function requestContextMiddleware(req: Request, _res: Response, next: NextFunction): void {
  store.run({ req }, next);
}

export function currentRequest(): Request | undefined {
  return store.getStore()?.req;
}

/** IP, user agent and sign-in session of the current request, where there is one. */
export function requestFacts(): { ip?: string; userAgent?: string; sessionId?: string } {
  const req = currentRequest();
  if (!req) return {};
  const forwarded = (req.headers?.['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim();
  const ua = req.headers?.['user-agent'];
  return {
    ip: forwarded || req.socket?.remoteAddress || undefined,
    userAgent: typeof ua === 'string' ? ua.slice(0, 300) : undefined,
    sessionId: (req as Request & { authSessionId?: string }).authSessionId,
  };
}

/** Run work as if inside a request (tests, and work started from a request in another tick). */
export function withRequest<T>(req: Request, fn: () => T): T {
  return store.run({ req }, fn);
}
