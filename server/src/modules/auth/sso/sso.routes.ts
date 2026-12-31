/** AUT-177: public sign-in routes for workspace SSO (mounted under /api/auth/sso). */
import express, { Router, type Request, type Response } from 'express';
import { env } from '../../../config/env';
import { asyncHandler } from '../../../utils/asyncHandler';
import { authLimiter } from '../../../middleware/rateLimit';
import { logAudit } from '../../auditLogs/logAudit';
import * as authService from '../auth.service';
import { issueOAuthExchangeCode } from '../oauthCode.store';
import { oauthErrorReason } from '../oauth.controller';
import { discoverByEmail, finishSamlSignIn, finishSignIn, samlMetadata, startSignIn } from './sso.service';

const router = Router();

/** The sign-in page asks with an email whether it belongs to a workspace's own single sign-on. */
router.post(
  '/discover',
  authLimiter,
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await discoverByEmail(req.body?.email) });
  })
);

router.get(
  '/:slug/start',
  authLimiter,
  asyncHandler(async (req: Request, res: Response) => {
    try {
      res.redirect(await startSignIn(req.params.slug, req.query.login_hint));
    } catch (err) {
      res.redirect(`${env.frontendUrl}/auth/error?reason=${oauthErrorReason(err)}`);
    }
  })
);

/** The same last step as every sign-in: disabled accounts refused, two-factor asked for where it is on. */
async function finish(req: Request, res: Response, userId: string) {
  const step = await authService.beginTaskflowSignIn(userId, 'sso');
  const result = authService.isTwoFactorChallenge(step)
    ? { twoFactorRequired: true as const, challengeToken: step.user.challengeToken, methods: step.user.methods }
    : { tokens: step.tokens };
  if (!authService.isTwoFactorChallenge(step)) logAudit({ userId, action: 'login', resourceType: 'auth', meta: { provider: 'sso', connection: req.params.slug } });
  res.redirect(`${env.frontendUrl}/auth/oauth-callback?code=${encodeURIComponent(await issueOAuthExchangeCode(result, 'taskflow'))}`);
}

router.get(
  '/:slug/callback',
  authLimiter,
  asyncHandler(async (req: Request, res: Response) => {
    try {
      await finish(req, res, await finishSignIn(req.params.slug, req.query as Record<string, unknown>));
    } catch (err) {
      res.redirect(`${env.frontendUrl}/auth/error?reason=${oauthErrorReason(err)}`);
    }
  })
);

// SAML 2.0 (AUT-324): the provider posts its response to the same address, and reads this service provider's metadata.
router.post(
  '/:slug/callback',
  authLimiter,
  express.urlencoded({ extended: false, limit: '512kb' }),
  asyncHandler(async (req: Request, res: Response) => {
    try {
      await finish(req, res, await finishSamlSignIn(req.params.slug, req.body ?? {}));
    } catch (err) {
      res.redirect(`${env.frontendUrl}/auth/error?reason=${oauthErrorReason(err)}`);
    }
  })
);
router.get(
  '/:slug/metadata',
  asyncHandler(async (req: Request, res: Response) => {
    res.type('application/samlmetadata+xml').send(await samlMetadata(req.params.slug));
  })
);

export const ssoRoutes = router;
