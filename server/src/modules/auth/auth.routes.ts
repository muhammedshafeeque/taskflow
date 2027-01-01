import { authLimiter, refreshLimiter } from '../../middleware/rateLimit';
import { Router } from 'express';
import {
  registerHandler,
  loginHandler,
  twoFactorVerifyHandler,
  twoFactorSetupHandler,
  twoFactorConfirmHandler,
  twoFactorDisableHandler,
  refreshHandler,
  logoutHandler,
  meHandler,
  changePasswordHandler,
  forgotPasswordHandler,
  resetPasswordHandler,
  updateProfileHandler,
  microsoftSsoHandler,
  microsoftSsoAuthorizeUrlHandler,
  publicConfigHandler,
  debugPermissionsHandler,
  setPasswordHandler,
  ideAuthStartHandler,
  ideAuthApproveHandler,
  ideAuthExchangeHandler,
  twoFactorStatusHandler,
  recoveryCodesHandler,
  passkeyListHandler,
  passkeyOptionsHandler,
  passkeyAddHandler,
  passkeyRenameHandler,
  passkeyRemoveHandler,
  twoFactorPasskeyOptionsHandler,
  twoFactorPasskeyVerifyHandler,
  passkeyLoginOptionsHandler,
  passkeyLoginHandler,
  notMeHandler,
} from './auth.controller';
import { oauthRoutes } from './oauth.routes';
import { ssoRoutes } from './sso/sso.routes';
import { signInConnectionRoutes } from './signInConnections.routes';

const router = Router();

router.use('/oauth', oauthRoutes);
// A workspace's own single sign-on (AUT-177).
router.use('/sso', ssoRoutes);
// Connected Google and Microsoft sign-ins (AUT-316).
router.use(signInConnectionRoutes);

router.post('/register', authLimiter, registerHandler);
router.get('/public-config', publicConfigHandler);
router.post('/login', authLimiter, loginHandler);
router.post('/2fa/verify', authLimiter, twoFactorVerifyHandler);
router.post('/2fa/setup', twoFactorSetupHandler);
router.post('/2fa/confirm', authLimiter, twoFactorConfirmHandler);
router.post('/2fa/disable', authLimiter, twoFactorDisableHandler);
// Recovery codes, passkeys and passwordless sign-in (AUT-176).
router.get('/2fa/status', twoFactorStatusHandler);
router.post('/2fa/recovery-codes', authLimiter, recoveryCodesHandler);
router.post('/2fa/passkey/options', authLimiter, twoFactorPasskeyOptionsHandler);
router.post('/2fa/passkey/verify', authLimiter, twoFactorPasskeyVerifyHandler);
router.post('/passkey/login/options', authLimiter, passkeyLoginOptionsHandler);
router.post('/passkey/login', authLimiter, passkeyLoginHandler);
// "It wasn't me" link in security emails (AUT-178).
router.post('/not-me', authLimiter, notMeHandler);
router.get('/passkeys', passkeyListHandler);
router.post('/passkeys/options', passkeyOptionsHandler);
router.post('/passkeys', authLimiter, passkeyAddHandler);
router.patch('/passkeys/:id', passkeyRenameHandler);
router.delete('/passkeys/:id', passkeyRemoveHandler);
router.post('/refresh', refreshLimiter, refreshHandler);
router.post('/logout', refreshLimiter, logoutHandler);
router.get('/me', meHandler);
router.get('/debug-permissions/:id', debugPermissionsHandler);
router.patch('/me', updateProfileHandler);
router.patch('/me/password', changePasswordHandler);
router.post('/set-password', setPasswordHandler);
router.post('/forgot-password', authLimiter, forgotPasswordHandler);
router.post('/reset-password', authLimiter, resetPasswordHandler);
/** @deprecated Prefer Passport browser flow at `/auth/oauth/microsoft` (redirect + JWT). Kept for clients still using auth-code exchange. */
router.post('/sso/microsoft', microsoftSsoHandler);
router.get('/sso/microsoft/url', microsoftSsoAuthorizeUrlHandler);

router.post('/ide/start', ideAuthStartHandler);
router.post('/ide/approve', ideAuthApproveHandler);
router.post('/ide/exchange', ideAuthExchangeHandler);

export const authRoutes = router;
