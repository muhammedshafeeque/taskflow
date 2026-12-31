import { UPLOAD_LIMITS } from '../../config/uploadLimits';
import { roleTreePermissions } from './accessProfile';
import { notMe, sendSecurityAlert } from './securityAlerts';
import * as twoFactor from './twoFactor.service';
import * as passkeys from './passkeys.service';
import { revokeAllSessions } from './authSession.service';
import { signInPolicyFor } from '../platformSettings/platformSettings.service';
import { Request, Response } from 'express';
import { asyncHandler } from '../../utils/asyncHandler';
import { validate } from '../../middleware/validate';
import { ApiError } from '../../utils/ApiError';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requireAnyPermission, requirePermission } from '../../middleware/requirePermission';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { accessProfile } from './accessExplain.service';
import { passwordRules } from './passwordPolicy';

/** What a page needs to explain the rules; whether breached passwords are checked is said, not how. */
async function publicPasswordRules() {
  const r = await passwordRules();
  return { minLength: r.minLength, require: r.require, checkBreached: r.checkBreached, history: r.history };
}
import { logAudit } from '../auditLogs/logAudit';
import * as analyticsService from '../analytics/analytics.service';
import {
  registerSchema,
  loginSchema,
  refreshSchema,
  logoutSchema,
  changePasswordSchema,
  setPasswordSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
  updateProfileSchema,
  microsoftSsoSchema,
  microsoftSsoAuthorizeUrlQuerySchema,
  ideAuthStartSchema,
  ideAuthApproveSchema,
  ideAuthExchangeSchema,
} from './auth.validation';
import * as authService from './auth.service';
import { Role } from '../roles/role.model';
import { User } from './user.model';
import { PRODUCT_NAME } from '../../config/brand';

const clientIp = (req: Request): string | undefined =>
  (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.socket?.remoteAddress;

export async function register(_req: import('express').Request, _res: Response): Promise<void> {
  if (!authService.isEmailPasswordAuthEnabled()) {
    throw new ApiError(403, 'Email/password authentication is disabled. Use single sign-on.');
  }
  if (!authService.isPublicSignupEnabled()) {
    throw new ApiError(403, 'Registration is disabled. Contact an administrator to get an account.');
  }
  const result = await authService.register(_req.body);
  _res.status(201).json({ success: true, data: result });
}

export async function login(req: Request, res: Response): Promise<void> {
  if (!authService.isEmailPasswordAuthEnabled()) {
    throw new ApiError(403, 'Email/password authentication is disabled. Use single sign-on.');
  }
  const ip = clientIp(req);
  const result = await authService.login(req.body, { ip });
  if ((result.user as { twoFactorRequired?: boolean }).twoFactorRequired) {
    res.status(200).json({ success: true, data: result.user });
    return;
  }
  const userId = (result.user as { id?: string }).id ?? '';
  logAudit({
    userId,
    action: 'login',
    resourceType: 'auth',
    meta: { email: req.body.email },
    ip,
  });
  analyticsService.logEvent(userId, 'login', 'auth').catch(() => {});
  res.status(200).json({ success: true, data: result });
}

export async function refresh(req: import('express').Request, res: Response): Promise<void> {
  const result = await authService.refresh(req.body.refreshToken);
  res.status(200).json({ success: true, data: result });
}

/** POST /auth/logout: end the session behind the refresh token, on this device only (AUT-76). */
export async function logout(req: import('express').Request, res: Response): Promise<void> {
  const ended = await authService.logout((req.body as { refreshToken?: string } | undefined)?.refreshToken);
  if (ended.userId) {
    logAudit({ userId: ended.userType === 'customer' ? undefined : ended.userId, action: 'auth.logout', resourceType: 'auth', resourceId: ended.userId, meta: { sessionId: ended.sessionId, userType: ended.userType } });
  }
  res.status(200).json({ success: true });
}

export async function me(req: import('express').Request, res: Response): Promise<void> {
  const userId = req.user?.id;
  if (!userId) throw new ApiError(401, 'Unauthorized');
  if (req.customerUser) {
    const data = await authService.customerMe(userId);
    res.status(200).json({ success: true, data: { user: { ...data, userType: 'customer' } } });
    return;
  }
  const authHeader = req.headers.authorization;
  const accessToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : '';
  const session = await authService.attachTaskflowOrganizations(userId, accessToken);
  const user = await authService.me(userId, req.activeOrganizationId ?? session.activeOrganizationId);
  res.status(200).json({
    success: true,
    data: { user: { ...user, userType: 'taskflow', ...session } },
  });
}

/**
 * @deprecated Use GET /core/access/profile, which says where each permission comes from (AUT-98).
 * What one person of the active workspace can do: their role, and the permissions they really hold here, worked out by
 * the same code as the permission checks (role tree, team and level rules, exceptions). Needs the right to read users
 * and roles, like the access explainer, and only finds people of the caller's workspace (AUT-174).
 */
export async function debugPermissions(req: import('express').Request, res: Response): Promise<void> {
  const requester = req.user;
  if (!requester) throw new ApiError(401, 'Unauthorized');
  const targetUserId = req.params.id;
  if (!targetUserId) throw new ApiError(400, 'User ID is required');
  const orgId = req.activeOrganizationId;
  if (!orgId) throw new ApiError(400, 'Choose a workspace first');
  const viewer = { orgId, userId: requester.id, permissions: requester.permissions ?? [] };
  // Refuses anyone who isn't an active member of this workspace, with the same message as an unknown id.
  const profile = await accessProfile(viewer, { userId: targetUserId });
  const target = await User.findById(targetUserId).select('role roleId mustChangePassword').lean();
  if (!target) throw new ApiError(404, 'User not found in this workspace');
  const role = target.roleId ? await Role.findById(target.roleId).select('name').lean() : null;
  const rolePermissions = target.roleId ? await roleTreePermissions([target.roleId]) : null;
  const effectivePermissions = profile.permissions.map((p) => p.code).sort();
  logAudit({ userId: requester.id, action: 'auth.permissions.debug', resourceType: 'user', resourceId: String(target._id), meta: { organizationId: orgId } });
  res.status(200).json({
    success: true,
    data: {
      userId: String(target._id),
      role: target.role,
      roleId: target.roleId ? String(target.roleId) : null,
      roleName: role?.name ?? null,
      mustChangePassword: target.mustChangePassword ?? false,
      effectivePermissions,
      rolePermissions,
      revoked: profile.revoked.map((r) => r.code),
    },
  });
}

export async function changePassword(req: import('express').Request, res: Response): Promise<void> {
  const userId = req.user?.id;
  if (!userId) throw new ApiError(401, 'Unauthorized');
  const { currentPassword, newPassword } = req.body;
  const { user, signedOutSessions } = await authService.changePassword(userId, currentPassword, newPassword, req.authSessionId);
  logAudit({ userId, action: 'auth.password_changed', resourceType: 'auth', resourceId: userId, meta: { signedOutSessions }, ip: clientIp(req) });
  void sendSecurityAlert(userId, 'password_changed');
  res.status(200).json({ success: true, data: { user, signedOutSessions } });
}

export async function setPassword(req: import('express').Request, res: Response): Promise<void> {
  const userId = req.user?.id;
  if (!userId) throw new ApiError(401, 'Unauthorized');
  const { newPassword, currentPassword } = req.body;
  const { user, signedOutSessions } = await authService.setPassword(userId, newPassword, currentPassword, req.authSessionId);
  logAudit({ userId, action: 'auth.password_set', resourceType: 'auth', resourceId: userId, meta: { signedOutSessions }, ip: clientIp(req) });
  void sendSecurityAlert(userId, 'password_changed');
  res.status(200).json({ success: true, data: { user, signedOutSessions } });
}

export async function updateProfile(req: import('express').Request, res: Response): Promise<void> {
  const userId = req.user?.id;
  if (!userId) throw new ApiError(401, 'Unauthorized');
  const { name, avatarUrl } = req.body;
  const user = await authService.updateProfile(userId, { name, avatarUrl });
  res.status(200).json({ success: true, data: { user } });
}

export async function forgotPassword(req: import('express').Request, res: Response): Promise<void> {
  await authService.forgotPassword(req.body.email);
  res.status(200).json({ success: true, data: { message: 'If an account exists, you will receive an email.' } });
}

export async function resetPassword(req: import('express').Request, res: Response): Promise<void> {
  const { token, newPassword } = req.body;
  const user = await authService.resetPassword(token, newPassword);
  const id = (user as { id?: string }).id ?? '';
  if (id) {
    logAudit({ userId: id, action: 'auth.password_reset', resourceType: 'auth', resourceId: id, meta: { signedOutSessions: 'all' } });
    void sendSecurityAlert(id, 'password_reset');
  }
  res.status(200).json({ success: true, data: { user } });
}

export async function microsoftSso(req: Request, res: Response): Promise<void> {
  const result = await authService.microsoftSso(req.body);
  // Two-factor is on: the client asks for the code and the sign-in is logged when it is verified.
  if (authService.isTwoFactorChallenge(result)) {
    res.status(200).json({ success: true, data: { twoFactorRequired: true, challengeToken: result.user.challengeToken, methods: result.user.methods } });
    return;
  }
  const u = result.user as { id?: string; email?: string };
  const ip = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.socket?.remoteAddress;
  logAudit({
    userId: u.id ?? '',
    action: 'login_sso_microsoft',
    resourceType: 'auth',
    meta: { email: u.email ?? '' },
    ip,
  });
  analyticsService.logEvent(u.id ?? '', 'login_sso_microsoft', 'auth').catch(() => {});
  res.status(200).json({ success: true, data: result });
}

export async function microsoftSsoAuthorizeUrl(req: Request, res: Response): Promise<void> {
  const redirectUri = (req.query as { redirectUri?: string }).redirectUri;
  const result = await authService.microsoftSsoAuthorizeUrl({ redirectUri });
  res.status(200).json({ success: true, data: result });
}

export async function publicConfig(_req: Request, res: Response): Promise<void> {
  res.status(200).json({
    success: true,
    // The password rules too, so sign-up and reset pages can show them before a password is sent (AUT-175).
    // And the upload limits, so the browser picks direct or chunked uploads and refuses a file that is too large (AUT-254).
    data: { ...authService.getPublicAuthConfig(), passwordRules: await publicPasswordRules(), uploadLimits: UPLOAD_LIMITS },
  });
}

export async function ideAuthStart(req: Request, res: Response): Promise<void> {
  const result = await authService.ideAuthStart(req.body);
  res.status(200).json({ success: true, data: result });
}

export async function ideAuthApprove(req: Request, res: Response): Promise<void> {
  const userId = req.user?.id;
  if (!userId) throw new ApiError(401, 'Unauthorized');
  if (req.customerUser) {
    throw new ApiError(403, `IDE login is only available for ${PRODUCT_NAME} workspace users`);
  }
  const result = await authService.ideAuthApprove(req.body.sid, userId);
  res.status(200).json({ success: true, data: result });
}

export async function ideAuthExchange(req: Request, res: Response): Promise<void> {
  const result = await authService.ideAuthExchange(req.body);
  const u = result.user as { id?: string; email?: string };
  const ip = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.socket?.remoteAddress;
  logAudit({
    userId: u.id ?? '',
    action: 'login_ide',
    resourceType: 'auth',
    meta: { email: u.email ?? '' },
    ip,
  });
  analyticsService.logEvent(u.id ?? '', 'login_ide', 'auth').catch(() => {});
  res.status(200).json({ success: true, data: result });
}

export const registerHandler = [
  validate(registerSchema.shape.body, 'body'),
  asyncHandler(register),
];

export const loginHandler = [
  validate(loginSchema.shape.body, 'body'),
  asyncHandler(login),
];

export const refreshHandler = [
  validate(refreshSchema.shape.body, 'body'),
  asyncHandler(refresh),
];

export const logoutHandler = [
  validate(logoutSchema.shape.body, 'body'),
  asyncHandler(logout),
];

export const meHandler = [
  authMiddleware,
  asyncHandler(me),
];

export const debugPermissionsHandler = [
  authMiddleware,
  // The same rights as "Why can this person do this?" (AUT-98), not a built-in role (AUT-174).
  requirePermission(TASK_FLOW_PERMISSIONS.AUTH.USER.READ),
  requireAnyPermission([TASK_FLOW_PERMISSIONS.AUTH.ROLE.READ, TASK_FLOW_PERMISSIONS.AUTH.ROLE.MANAGE_ALL]),
  asyncHandler(debugPermissions),
];

export const changePasswordHandler = [
  authMiddleware,
  validate(changePasswordSchema.shape.body, 'body'),
  asyncHandler(changePassword),
];

export const setPasswordHandler = [
  authMiddleware,
  validate(setPasswordSchema.shape.body, 'body'),
  asyncHandler(setPassword),
];

export const updateProfileHandler = [
  authMiddleware,
  validate(updateProfileSchema.shape.body, 'body'),
  asyncHandler(updateProfile),
];

export const forgotPasswordHandler = [
  validate(forgotPasswordSchema.shape.body, 'body'),
  asyncHandler(forgotPassword),
];

export const resetPasswordHandler = [
  validate(resetPasswordSchema.shape.body, 'body'),
  asyncHandler(resetPassword),
];

export const microsoftSsoHandler = [
  validate(microsoftSsoSchema.shape.body, 'body'),
  asyncHandler(microsoftSso),
];

export const microsoftSsoAuthorizeUrlHandler = [
  validate(microsoftSsoAuthorizeUrlQuerySchema.shape.query, 'query'),
  asyncHandler(microsoftSsoAuthorizeUrl),
];

export const publicConfigHandler = [
  asyncHandler(publicConfig),
];

export const ideAuthStartHandler = [
  validate(ideAuthStartSchema.shape.body, 'body'),
  asyncHandler(ideAuthStart),
];

export const ideAuthApproveHandler = [
  authMiddleware,
  validate(ideAuthApproveSchema.shape.body, 'body'),
  asyncHandler(ideAuthApprove),
];

export const ideAuthExchangeHandler = [
  validate(ideAuthExchangeSchema.shape.body, 'body'),
  asyncHandler(ideAuthExchange),
];

/** 2FA: exchange the challenge from /login plus an authenticator (or recovery) code for tokens. */
export const twoFactorVerifyHandler = asyncHandler(async (req: Request, res: Response) => {
  const { challengeToken, code } = (req.body ?? {}) as { challengeToken?: string; code?: string };
  if (!challengeToken || !code) throw new ApiError(400, 'challengeToken and code are required');
  // Portal users sign in on the same page, so their code step comes here too (AUT-176).
  const who = twoFactor.challengeWho(challengeToken);
  const userId = await twoFactor.verifyChallenge(challengeToken, code, clientIp(req), who);
  const result = who === 'customer' ? await authService.completeCustomerLogin(userId) : await authService.completeTaskflowLogin(userId);
  logAudit({ userId, action: 'login', resourceType: 'auth', meta: { twoFactor: true, portal: who === 'customer' } });
  res.json({ success: true, data: result });
});

export const twoFactorSetupHandler = [
  authMiddleware,
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await twoFactor.beginSetup(req.user!.id) });
  }),
];

export const twoFactorConfirmHandler = [
  authMiddleware,
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user!.id;
    const result = await twoFactor.confirmSetup(userId, String(req.body?.code ?? ''));
    // Sessions signed in without the second step end; this one stays (AUT-171).
    const signedOutSessions = await revokeAllSessions(userId, req.authSessionId);
    logAudit({ userId, action: 'auth.two_factor.enabled', resourceType: 'auth', resourceId: userId, meta: { signedOutSessions }, ip: clientIp(req) });
    void sendSecurityAlert(userId, 'two_factor_on');
    res.json({ success: true, data: { ...result, signedOutSessions } });
  }),
];

export const twoFactorDisableHandler = [
  authMiddleware,
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user!.id;
    if ((await signInPolicyFor(userId)).requireTwoFactor) throw new ApiError(403, 'Your organisation requires two-factor authentication');
    const { changed, ...result } = await twoFactor.disable(userId, String(req.body?.code ?? ''));
    let signedOutSessions = 0;
    if (changed) {
      signedOutSessions = await revokeAllSessions(userId, req.authSessionId);
      logAudit({ userId, action: 'auth.two_factor.disabled', resourceType: 'auth', resourceId: userId, meta: { signedOutSessions }, ip: clientIp(req) });
      void sendSecurityAlert(userId, 'two_factor_off');
    }
    res.json({ success: true, data: { ...result, signedOutSessions } });
  }),
];

// ── Recovery codes and passkeys (AUT-176) ─────────────────────────────────

/** Two-factor as it stands: on or off, unused recovery codes, and passkeys. */
export const twoFactorStatusHandler = [
  authMiddleware,
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user!.id;
    res.json({ success: true, data: { ...(await twoFactor.status(userId)), passkeys: await passkeys.listPasskeys(userId) } });
  }),
];

/** New recovery codes, after a code from the authenticator app or the password. The old ones stop working. */
export const recoveryCodesHandler = [
  authMiddleware,
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user!.id;
    const data = await twoFactor.regenerateRecoveryCodes(userId, { code: req.body?.code, password: req.body?.password });
    logAudit({ userId, action: 'auth.two_factor.recovery_codes_regenerated', resourceType: 'auth', resourceId: userId, ip: clientIp(req) });
    res.json({ success: true, data });
  }),
];

export const passkeyListHandler = [authMiddleware, asyncHandler(async (req: Request, res: Response) => res.json({ success: true, data: await passkeys.listPasskeys(req.user!.id) }))];
export const passkeyOptionsHandler = [authMiddleware, asyncHandler(async (req: Request, res: Response) => res.json({ success: true, data: await passkeys.registrationOptions(req.user!.id) }))];
export const passkeyAddHandler = [
  authMiddleware,
  asyncHandler(async (req: Request, res: Response) => res.status(201).json({ success: true, data: await passkeys.registerPasskey(req.user!.id, req.body ?? {}, clientIp(req)) })),
];
export const passkeyRenameHandler = [authMiddleware, asyncHandler(async (req: Request, res: Response) => res.json({ success: true, data: await passkeys.renamePasskey(req.user!.id, req.params.id, req.body?.name) }))];
export const passkeyRemoveHandler = [authMiddleware, asyncHandler(async (req: Request, res: Response) => res.json({ success: true, data: await passkeys.removePasskey(req.user!.id, req.params.id, clientIp(req)) }))];

/** The second step with a passkey instead of an authenticator code. */
// The same steps serve a portal sign-in: the challenge says whose it is (AUT-323).
export const twoFactorPasskeyOptionsHandler = asyncHandler(async (req: Request, res: Response) => {
  const token = String(req.body?.challengeToken ?? '');
  res.json({ success: true, data: await passkeys.twoFactorOptions(token, twoFactor.challengeWho(token)) });
});
export const twoFactorPasskeyVerifyHandler = asyncHandler(async (req: Request, res: Response) => {
  const who = twoFactor.challengeWho(String(req.body?.challengeToken ?? ''));
  const userId = await passkeys.verifyTwoFactorPasskey(req.body ?? {}, who);
  if (who === 'customer') {
    const result = await authService.completeCustomerLogin(userId);
    logAudit({ userId, action: 'portal.login', resourceType: 'customer_user', resourceId: userId, meta: { twoFactor: true, passkey: true }, ip: clientIp(req) });
    return void res.json({ success: true, data: result });
  }
  const result = await authService.completeTaskflowLogin(userId);
  logAudit({ userId, action: 'login', resourceType: 'auth', meta: { twoFactor: true, passkey: true }, ip: clientIp(req) });
  res.json({ success: true, data: result });
});

/** Passwordless sign-in with a passkey unlocked by fingerprint, face or PIN. */
export const passkeyLoginOptionsHandler = asyncHandler(async (_req: Request, res: Response) => {
  res.json({ success: true, data: passkeys.loginOptions() });
});
export const passkeyLoginHandler = asyncHandler(async (req: Request, res: Response) => {
  const { userId, who } = await passkeys.verifyPasskeySignIn(req.body ?? {});
  if (who === 'customer') {
    const result = await authService.completeCustomerLogin(userId);
    logAudit({ userId, action: 'portal.login', resourceType: 'customer_user', resourceId: userId, meta: { passkey: true, passwordless: true }, ip: clientIp(req) });
    return void res.json({ success: true, data: result });
  }
  const result = await authService.completeTaskflowLogin(userId);
  logAudit({ userId, action: 'login', resourceType: 'auth', meta: { passkey: true, passwordless: true }, ip: clientIp(req) });
  res.json({ success: true, data: result });
});

/** "It wasn't me" from a security email (AUT-178): signs out every session on the account. */
export const notMeHandler = asyncHandler(async (req: Request, res: Response) => {
  res.json({ success: true, data: await notMe(req.body?.token) });
});
