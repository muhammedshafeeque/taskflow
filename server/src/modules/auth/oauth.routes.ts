import express from 'express';
import passport from 'passport';
import { env } from '../../config/env';
import { authLimiter } from '../../middleware/rateLimit';
import { asyncHandler } from '../../utils/asyncHandler';
import type { NextFunction, Request, Response } from 'express';
import {
  oauthSuccessHandler,
  oauthFailureHandler,
  oauthExchangeHandler,
  oauthErrorReason,
} from './oauth.controller';
import './strategies/google.strategy';
import './strategies/microsoftOAuth.strategy';

const router = express.Router();

/** The provider's callback: a refused account (organisation not allowed, unverified email…) goes to the error page with its reason. */
function providerCallback(name: string) {
  return (req: Request, res: Response, next: NextFunction) =>
    passport.authenticate(name, { session: false }, (err: unknown, user: unknown) => {
      // An account that matched by email but needs proof first goes to the page that asks for it (AUT-316).
      const linkToken = (err as { details?: { linkToken?: string } } | null)?.details?.linkToken;
      if (linkToken) return res.redirect(`${env.frontendUrl}/auth/link?token=${encodeURIComponent(linkToken)}`);
      if (err || !user) return res.redirect(`${env.frontendUrl}/auth/error?reason=${err ? oauthErrorReason(err) : 'oauth_failed'}`);
      req.user = user as Express.User;
      return next();
    })(req, res, next);
}

router.post('/exchange', authLimiter, asyncHandler(oauthExchangeHandler));

if (env.googleClientId && env.googleClientSecret) {
  router.get('/google', passport.authenticate('google', { session: false, scope: ['profile', 'email'] }));
  router.get(
    '/google/callback',
    providerCallback('google'),
    oauthSuccessHandler
  );
}

if (env.azureAdClientId && env.azureAdClientSecret) {
  router.get('/microsoft', passport.authenticate('microsoft-oauth', { session: false }));
  router.get(
    '/microsoft/callback',
    providerCallback('microsoft-oauth'),
    oauthSuccessHandler
  );
}

router.get('/failed', oauthFailureHandler);

export const oauthRoutes = router;
