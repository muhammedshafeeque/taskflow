/** AUT-316: connected Google and Microsoft sign-ins (profile), and proving an account to link a sign-in to it. */
import { Router, type Request, type Response } from 'express';
import { env } from '../../config/env';
import { authMiddleware } from '../../middleware/auth.middleware';
import { authLimiter } from '../../middleware/rateLimit';
import { asyncHandler } from '../../utils/asyncHandler';
import * as connections from './signInConnections';

type R = Request & { user?: { id: string } };
export const signInConnectionRoutes = Router();

// The provider sends the browser back here; there's no app session on this request, the one-time state carries who.
signInConnectionRoutes.get('/connections/:provider/callback', asyncHandler(async (req: Request, res: Response) => {
  const out = await connections.finishConnect(req.params.provider, req.query.code, req.query.state).catch(() => ({ ok: false, message: 'The sign-in could not be connected. Try again.' }));
  const q = new URLSearchParams({ connection: out.ok ? 'connected' : 'failed', connectionMessage: out.message });
  res.redirect(`${env.frontendUrl}/profile?${q.toString()}`);
}));

signInConnectionRoutes.get('/connections', authMiddleware, asyncHandler(async (req: R, res: Response) => {
  res.json({ success: true, data: await connections.connectionsOf(req.user!.id) });
}));
signInConnectionRoutes.post('/connections/:provider/start', authMiddleware, asyncHandler(async (req: R, res: Response) => {
  res.json({ success: true, data: { url: await connections.startConnect(req.user!.id, req.params.provider) } });
}));
signInConnectionRoutes.delete('/connections/:provider', authMiddleware, asyncHandler(async (req: R, res: Response) => {
  await connections.disconnect(req.user!.id, req.params.provider);
  res.json({ success: true, data: await connections.connectionsOf(req.user!.id) });
}));

// Not signed in yet: the token from the sign-in that matched by email is the only key.
signInConnectionRoutes.get('/link/:token', authLimiter, asyncHandler(async (req: Request, res: Response) => {
  res.json({ success: true, data: await connections.describePendingLink(String(req.params.token)) });
}));
signInConnectionRoutes.post('/link/:token/password', authLimiter, asyncHandler(async (req: Request, res: Response) => {
  res.json({ success: true, data: await connections.linkWithPassword(String(req.params.token), req.body?.password, req.ip) });
}));
signInConnectionRoutes.post('/link/:token/email', authLimiter, asyncHandler(async (req: Request, res: Response) => {
  res.json({ success: true, data: await connections.sendLinkEmail(String(req.params.token)) });
}));
signInConnectionRoutes.post('/link-confirm', authLimiter, asyncHandler(async (req: Request, res: Response) => {
  res.json({ success: true, data: await connections.confirmLinkEmail(String(req.body?.code ?? '')) });
}));
