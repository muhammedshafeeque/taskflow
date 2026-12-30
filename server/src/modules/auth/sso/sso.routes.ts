/** AUT-177: public sign-in routes for workspace SSO (mounted under /api/auth/sso). */
import { Router, type Request, type Response } from 'express';
import { env } from '../../../config/env';
import { asyncHandler } from '../../../utils/asyncHandler';
import { authLimiter } from '../../../middleware/rateLimit';
import { logAudit } from '../../auditLogs/logAudit';
import * as authService from '../auth.service';
import { issueOAuthExchangeCode } from '../oauthCode.store';
import { oauthErrorReason } from '../oauth.controller';
import { discoverByEmail, finishSignIn, startSignIn } from './sso.service';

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

router.get(
  '/:slug/callback',
  authLimiter,
  asyncHandler(async (req: Request, res: Response) => {
    try {
      const userId = await finishSignIn(req.params.slug, req.query as Record<string, unknown>);
      // The same last step as every sign-in: disabled accounts refused, two-factor asked for where it is on.
      const step = await authService.beginTaskflowSignIn(userId, 'sso');
      const result = authService.isTwoFactorChallenge(step)
        ? { twoFactorRequired: true as const, challengeToken: step.user.challengeToken, methods: step.user.methods }
        : { tokens: step.tokens };
      if (!authService.isTwoFactorChallenge(step)) logAudit({ userId, action: 'login', resourceType: 'auth', meta: { provider: 'sso', connection: req.params.slug } });
      res.redirect(`${env.frontendUrl}/auth/oauth-callback?code=${encodeURIComponent(await issueOAuthExchangeCode(result, 'taskflow'))}`);
    } catch (err) {
      res.redirect(`${env.frontendUrl}/auth/error?reason=${oauthErrorReason(err)}`);
    }
  })
);

export const ssoRoutes = router;
