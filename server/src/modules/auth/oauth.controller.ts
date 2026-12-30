import { Request, Response } from 'express';
import { logAudit } from '../auditLogs/logAudit';
import { env } from '../../config/env';
import { ApiError } from '../../utils/ApiError';
import * as authService from './auth.service';
import {
  consumeOAuthExchangeCode,
  issueOAuthExchangeCode,
} from './oauthCode.store';

/** Reasons the sign-in error page explains; anything else is the provider's own failure. */
const REASONS: Record<string, string> = {
  ACCOUNT_DISABLED: 'account_disabled',
  SSO_TENANT_NOT_ALLOWED: 'organisation_not_allowed',
  SSO_TENANT_NOT_SET_UP: 'organisation_not_set_up',
  SSO_EMAIL_NOT_VERIFIED: 'email_not_verified',
  // Workspace SSO (AUT-177).
  SSO_DOMAIN_NOT_ALLOWED: 'domain_not_allowed',
  SSO_NO_EMAIL: 'no_email',
  SSO_LINK_NOT_ALLOWED: 'account_exists',
  SSO_NO_ACCOUNT: 'no_account',
  SSO_STATE: 'expired',
  SSO_PROVIDER_ERROR: 'provider_refused',
};

/** A short code for the error page's address; never the message itself. */
export function oauthErrorReason(err: unknown): string {
  if (err instanceof ApiError) {
    const code = (err.details as { code?: string } | undefined)?.code;
    if (code && REASONS[code]) return REASONS[code];
    if (err.statusCode === 403 && /does not exist/i.test(err.message)) return 'no_account';
  }
  return 'oauth_failed';
}

export async function oauthSuccessHandler(req: Request, res: Response): Promise<void> {
  const user = req.user as
    | { _id?: { toString(): string }; id?: string; userType?: string }
    | undefined;
  const sub =
    user && '_id' in user && user._id
      ? user._id.toString()
      : user && 'id' in user && user.id
        ? user.id
        : undefined;
  if (!sub) {
    res.redirect(`${env.frontendUrl}/auth/error?reason=no_user`);
    return;
  }
  const ut =
    user && 'userType' in user && typeof user.userType === 'string' ? user.userType : 'taskflow';
  try {
    // The same last step as a password sign-in: disabled accounts are refused and two-factor is asked for (AUT-170).
    const step = await authService.beginTaskflowSignIn(sub, 'sso');
    const provider = String(req.originalUrl ?? '').includes('microsoft') ? 'microsoft' : 'google';
    // Google and Microsoft sign-ins are recorded like password ones (AUT-178); with two-factor on, when it is verified.
    if (!authService.isTwoFactorChallenge(step)) logAudit({ userId: sub, action: 'login', resourceType: 'auth', meta: { provider } });
    const result = authService.isTwoFactorChallenge(step)
      ? { twoFactorRequired: true as const, challengeToken: step.user.challengeToken, methods: step.user.methods }
      : { tokens: step.tokens };
    const code = await issueOAuthExchangeCode(result, ut);
    res.redirect(
      `${env.frontendUrl}/auth/oauth-callback?code=${encodeURIComponent(code)}`
    );
  } catch (err) {
    logAudit({ userId: sub, action: 'auth.login_failed', resourceType: 'auth', resourceId: sub, meta: { reason: oauthErrorReason(err), provider: String(req.originalUrl ?? '').includes('microsoft') ? 'microsoft' : 'google' } });
    res.redirect(`${env.frontendUrl}/auth/error?reason=${oauthErrorReason(err)}`);
  }
}

/** Passport's own failure (provider error, or the account lookup refused): the reason goes to the error page. */
export function oauthFailureHandler(req: Request, res: Response): void {
  logAudit({ action: 'auth.login_failed', resourceType: 'auth', meta: { reason: 'oauth_failed', provider: String(req.originalUrl ?? '').includes('microsoft') ? 'microsoft' : 'google' } });
  res.redirect(`${env.frontendUrl}/auth/error?reason=oauth_failed`);
}

/** Exchange one-time OAuth code for access + refresh tokens (no JWT in redirect URL). */
export async function oauthExchangeHandler(req: Request, res: Response): Promise<void> {
  const code = String((req.body as { code?: string })?.code || '').trim();
  if (!code) throw new ApiError(400, 'code is required');
  const result = await consumeOAuthExchangeCode(code);
  if (!result) throw new ApiError(401, 'Invalid or expired OAuth code');
  res.json({ success: true, data: result });
}
