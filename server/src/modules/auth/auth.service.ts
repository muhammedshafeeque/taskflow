import mongoose from 'mongoose';
import { canCreateWorkspace } from '../platformSettings/platformSettings.service';
import { assertUserSeatAvailable } from '../users/userSeats';
import { ssoOnlyConnectionFor } from './sso/sso.service';
import { logAudit } from '../auditLogs/logAudit';
import { noteSignIn } from './securityAlerts';
import { permissionsFor, type PermissionSubject } from './accessProfile';
import { issueChallenge } from './twoFactor.service';
import { assertMicrosoftTenantAllowed, readMicrosoftIdToken } from './microsoftIdentity';
import { assertPasswordAllowed, nextHistory, passwordExpired, passwordRules } from './passwordPolicy';
import { defaultRoleAssignment, getPlatformSettings, signInPolicyFor } from '../platformSettings/platformSettings.service';
import * as authSessions from './authSession.service';
import { assertNotLocked, clearFailedSignIns, failedSignInDelayMs, recordFailedSignIn, unlockUpdate } from './loginLockout';
import bcrypt from 'bcryptjs';
import { hitCounter } from '../../middleware/rateLimit';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { User, IUser, UserType, AuthProvider } from './user.model';
import { DEFAULT_USER_PERMISSIONS, ALL_CUSTOMER_PERMISSIONS } from '../../shared/constants/permissions';
import { effectiveCustomerPermissions } from '../../shared/constants/legacyPermissionMap';
import { Role } from '../roles/role.model';
import { ApiError } from '../../utils/ApiError';
import { env } from '../../config/env';
import { sendForgotPasswordEmail } from '../../services/email.service';
import type { RegisterInput, LoginInput, MicrosoftSsoInput } from './auth.validation';
import { resolveEffectiveGlobalPermissions } from './effectivePermissions';
import { mergeTaskflowPermissionFloor } from './permissionMerge';
import { CustomerUser } from '../customer-portal/customer-user/customerUser.model';
import { CustomerOrg } from '../customer-portal/customer-org/customerOrg.model';
import * as organizationsService from '../organizations/organizations.service';
import {
  approveIdeSession,
  createIdeSession,
  exchangeIdeCode,
  isAllowedIdeRedirectUri,
} from './ideAuth.session';
import { PRODUCT_NAME } from '../../config/brand';

const SALT_ROUNDS = 10;

async function fetchJson<T>(url: string, init?: RequestInit): Promise<{ ok: boolean; status: number; data: T | null; text: string }> {
  const res = await fetch(url, init);
  const text = await res.text();
  let data: T | null = null;
  try {
    data = text ? (JSON.parse(text) as T) : null;
  } catch {
    data = null;
  }
  return { ok: res.ok, status: res.status, data, text };
}

function ensureMicrosoftConfigured() {
  if (!env.azureAdClientId || !env.azureAdClientSecret) {
    throw new ApiError(500, 'Microsoft SSO is not configured (missing AZURE_AD_CLIENT_ID/AZURE_AD_CLIENT_SECRET)');
  }
  if (!env.msTokenEndpoint) {
    throw new ApiError(500, 'Microsoft SSO is not configured (missing MS_TOKEN_ENDPOINT)');
  }
}

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
  expiresIn: string;
  /** Sign out after this many minutes without activity (AUT-76); the app also enforces it across tabs. */
  sessionIdleMinutes: number;
}

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  avatarUrl?: string;
  role: string;
  roleId?: string;
  roleName?: string;
  permissions: string[];
  mustChangePassword: boolean;
  twoFactorEnabled?: boolean;
  /** Workspace requires 2FA and this user hasn't set it up yet. */
  mustSetupTwoFactor?: boolean;
  /** This install lets them create workspaces (AUT-344). */
  canCreateWorkspace?: boolean;
  createdAt?: string;
}

function hashToken(raw: string): string {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

/**
 * Access + refresh tokens for a session (AUT-76). Without `session` a new session is started (a new sign-in);
 * refresh and workspace switches pass the session they continue.
 */
async function signTokens(
  sub: string,
  userType: 'taskflow' | 'customer',
  extra?: { orgId?: string; activeOrganizationId?: string },
  session?: { sid: string; jti: string }
): Promise<AuthTokens> {
  const { sid, jti } = session ?? (await authSessions.createSession(sub, userType));
  const options = { expiresIn: env.jwtExpiresIn };
  const payload: Record<string, unknown> = { sub, userType, sid };
  if (userType === 'customer' && extra?.orgId) payload.orgId = extra.orgId;
  if (userType === 'taskflow' && extra?.activeOrganizationId) {
    payload.activeOrganizationId = extra.activeOrganizationId;
  }
  const refreshPayload: Record<string, unknown> = {
    sub,
    userType,
    type: 'refresh',
    sid,
    jti,
    ...(userType === 'customer' && extra?.orgId ? { orgId: extra.orgId } : {}),
    ...(userType === 'taskflow' && extra?.activeOrganizationId
      ? { activeOrganizationId: extra.activeOrganizationId }
      : {}),
  };

  const accessToken = jwt.sign(payload, env.jwtSecret, options as jwt.SignOptions);
  const refreshToken = jwt.sign(refreshPayload, env.jwtRefreshSecret, {
    expiresIn: env.jwtRefreshExpiresIn,
  } as jwt.SignOptions);
  return {
    accessToken,
    refreshToken,
    expiresIn: env.jwtExpiresIn,
    sessionIdleMinutes: Math.round((await authSessions.sessionIdleMs(sub)) / 60000),
  };
}

/** The session and token id a refresh token stands for; throws 401 when it isn't a valid refresh token. */
function readRefreshToken(refreshToken: string) {
  let decoded: { sub?: string; type?: string; userType?: string; orgId?: string; activeOrganizationId?: string; jti?: string; sid?: string };
  try {
    decoded = jwt.verify(refreshToken, env.jwtRefreshSecret) as typeof decoded;
  } catch {
    try {
      // Migration: accept refresh tokens signed with the old access secret once.
      decoded = jwt.verify(refreshToken, env.jwtSecret) as typeof decoded;
    } catch {
      throw new ApiError(401, 'Your session has ended. Please sign in again.');
    }
  }
  if (decoded.type !== 'refresh' || !decoded.sub) throw new ApiError(401, 'Invalid refresh token');
  return decoded;
}

/**
 * Check a refresh token against its session and move the session on. Tokens from before sessions (AUT-76)
 * are accepted once if they are the user's last issued one, and then get a session of their own.
 */
async function nextSessionToken(
  decoded: ReturnType<typeof readRefreshToken>,
  storedLegacyJti: string | null | undefined,
  userType: 'taskflow' | 'customer'
): Promise<{ sid: string; jti: string }> {
  if (decoded.sid) return authSessions.rotateSession(decoded.sid, decoded.sub!, decoded.jti);
  if (decoded.jti && storedLegacyJti && storedLegacyJti !== decoded.jti) {
    throw new ApiError(401, 'Refresh token has been revoked');
  }
  return authSessions.createSession(decoded.sub!, userType);
}

/** Sign out the session behind a refresh token (POST /auth/logout). Invalid or ended tokens are ignored. */
export async function logout(refreshToken: string | undefined): Promise<{ userId?: string; userType?: string; sessionId?: string }> {
  if (!refreshToken) return {};
  try {
    const decoded = readRefreshToken(refreshToken);
    if (decoded.sid) await authSessions.revokeSession(decoded.sid);
    return { userId: decoded.sub, userType: decoded.userType, sessionId: decoded.sid };
  } catch {
    /* already invalid: nothing to end */
    return {};
  }
}

/** Session id carried by an access token (to keep the session when switching workspace). */
export function sessionIdFromAccessToken(accessToken: string | undefined): string | undefined {
  if (!accessToken) return undefined;
  const d = jwt.decode(accessToken) as { sid?: unknown } | null;
  return typeof d?.sid === 'string' ? d.sid : undefined;
}

async function buildTaskflowSession(
  userId: string,
  preferredOrganizationId?: string
): Promise<{
  activeOrganizationId?: string;
  organizations: organizationsService.OrganizationSummary[];
}> {
  const organizations = await organizationsService.listOrganizationsForUser(userId);
  const usable = (id?: string) => Boolean(id) && organizations.some((o) => o.id === id && o.status !== 'archived');
  let activeOrganizationId = preferredOrganizationId;
  if (activeOrganizationId && !organizations.some((o) => o.id === activeOrganizationId)) {
    activeOrganizationId = undefined;
  }
  // Else the workspace they used last, on any device, while they still belong to it (AUT-342).
  if (!activeOrganizationId && mongoose.Types.ObjectId.isValid(userId)) {
    const last = (await User.findById(userId).select('lastOrganizationId').lean())?.lastOrganizationId;
    if (last && usable(String(last))) activeOrganizationId = String(last);
  }
  if (!activeOrganizationId && organizations.length > 0) {
    activeOrganizationId = organizations[0].id;
  }
  return { activeOrganizationId, organizations };
}

export async function attachTaskflowOrganizations(
  userId: string,
  accessToken: string
): Promise<{
  activeOrganizationId?: string;
  organizations: organizationsService.OrganizationSummary[];
}> {
  let preferred: string | undefined;
  try {
    const d = jwt.decode(accessToken) as { activeOrganizationId?: string } | null;
    preferred = d?.activeOrganizationId;
  } catch {
    preferred = undefined;
  }
  return buildTaskflowSession(userId, preferred);
}

export async function switchTaskflowOrganization(
  userId: string,
  organizationId: string,
  sessionId?: string
): Promise<{ user: AuthUser | Record<string, unknown>; tokens: AuthTokens }> {
  await organizationsService.assertActiveMember(userId, organizationId);
  const user = await User.findById(userId).lean();
  if (!user) throw new ApiError(401, 'User not found');
  const u = user as { enabled?: boolean };
  if (u.enabled === false) {
    throw new ApiError(401, 'Account is disabled');
  }
  const { activeOrganizationId, organizations } = await buildTaskflowSession(userId, organizationId);
  if (activeOrganizationId) await User.updateOne({ _id: userId }, { $set: { lastOrganizationId: activeOrganizationId } });
  const session = await authSessions.continueSession(sessionId, userId, 'taskflow');
  const tokens = await signTokens(userId, 'taskflow', { activeOrganizationId }, session);
  // Permissions for the workspace they're entering: its team and level rules (AUT-341).
  const authUser = await toAuthUser(user as unknown as IUser & { roleId?: unknown; mustChangePassword?: boolean }, activeOrganizationId);
  logAudit({ userId, action: 'auth.workspace_switched', resourceType: 'organization', resourceId: activeOrganizationId, meta: { workspaceId: activeOrganizationId } });
  return {
    user: {
      ...authUser,
      userType: 'taskflow',
      activeOrganizationId,
      organizations,
    },
    tokens,
  };
}

/**
 * @deprecated Skips two-factor: use beginTaskflowSignIn, which every sign-in goes through (AUT-170).
 * Kept for callers that already proved who the user is and need tokens; still refuses a disabled account.
 */
export async function issueTaskflowTokensForOAuth(userId: string): Promise<AuthTokens> {
  await signInCheckedUser(userId);
  const { activeOrganizationId } = await buildTaskflowSession(userId);
  return signTokens(userId, 'taskflow', { activeOrganizationId });
}

/** @deprecated Prefer issueTaskflowTokensForOAuth — access-only helper for legacy callers. */
export async function issueTaskflowAccessTokenForOAuth(userId: string): Promise<string> {
  const tokens = await issueTaskflowTokensForOAuth(userId);
  return tokens.accessToken;
}

/** `orgId`: the workspace whose team and level rules apply (left out where it isn't known yet). */
async function toAuthUser(user: IUser & { roleId?: unknown; mustChangePassword?: boolean }, orgId?: string): Promise<AuthUser> {
  let roleName: string | undefined;
  if (user.roleId) {
    const role = await Role.findById(user.roleId).select('name').lean();
    if (role?.name) roleName = role.name;
  }
  if (!roleName) roleName = user.role === 'admin' ? 'Administrator' : 'Member';

  const mustChange = user.mustChangePassword ?? false;
  // Same as the auth middleware — never the stored user.permissions snapshot.
  const permissions = await permissionsFor(user as unknown as PermissionSubject, orgId);
  const u = user as IUser & { avatarUrl?: string; createdAt?: Date };
  return {
    id: user._id.toString(),
    email: user.email,
    name: user.name,
    avatarUrl: u.avatarUrl || undefined,
    role: user.role,
    roleId: user.roleId ? String(user.roleId) : undefined,
    roleName,
    permissions,
    mustChangePassword: mustChange,
    twoFactorEnabled: Boolean((user as { twoFactorEnabled?: boolean }).twoFactorEnabled),
    mustSetupTwoFactor: (await signInPolicyFor(user._id.toString())).requireTwoFactor && !(user as { twoFactorEnabled?: boolean }).twoFactorEnabled,
    canCreateWorkspace: await canCreateWorkspace(user),
    createdAt: u.createdAt ? u.createdAt.toISOString() : undefined,
  };
}

export async function register(input: RegisterInput): Promise<{ user: AuthUser; tokens: AuthTokens }> {
  if (!isEmailPasswordAuthEnabled()) {
    throw new ApiError(403, 'Email/password authentication is disabled. Use single sign-on.');
  }
  const existing = await User.findOne({ email: input.email }).lean();
  if (existing) {
    throw new ApiError(409, 'Email already registered');
  }
  await assertUserSeatAvailable('User limit reached. Ask an administrator.');
  await assertPasswordAllowed(input.password, { email: input.email, name: input.name });

  const assignment = await defaultRoleAssignment();
  const user = await User.create({
    email: input.email,
    // User model hashes password in pre-save hook.
    password: input.password,
    passwordChangedAt: new Date(),
    name: input.name,
    role: 'user',
    roleId: assignment.roleId,
    permissions: assignment.permissions,
  });

  const tokens = await signTokens(user._id.toString(), 'taskflow');
  const authUser = await toAuthUser(user);
  return { user: authUser, tokens };
}

/** How someone proved who they are, before any second factor. */
export type SignInMethod = 'password' | 'sso';
export type SignInSession = { user: AuthUser | Record<string, unknown>; tokens: AuthTokens };
export type TwoFactorChallenge = { user: { twoFactorRequired: true; challengeToken: string; methods?: string[] }; tokens: undefined };

/** The sign-in stopped at the authenticator code: the client answers the challenge at /auth/2fa/verify. */
export function isTwoFactorChallenge(step: SignInSession | TwoFactorChallenge): step is TwoFactorChallenge {
  return !step.tokens;
}

/** The account may sign in at all: it exists, is switched on and is not a service account. */
async function signInCheckedUser(userId: string) {
  const user = await User.findById(userId).select('enabled isServiceAccount twoFactorEnabled passkeyCount').lean();
  if (!user) throw new ApiError(401, 'User not found');
  if ((user as { enabled?: boolean }).enabled === false) throw new ApiError(401, 'Account is disabled', { code: 'ACCOUNT_DISABLED' });
  if ((user as { isServiceAccount?: boolean }).isServiceAccount) throw new ApiError(401, 'This account cannot sign in');
  return user as { twoFactorEnabled?: boolean; passkeyCount?: number };
}

/**
 * Every staff sign-in goes through here once the first step (password, Google or Microsoft) has passed (AUT-170).
 * It refuses disabled and service accounts and asks for the authenticator code when the person has two-factor on.
 * Google and Microsoft skip the code only when Core → Security says to trust the provider's own check. When the
 * workspace requires two-factor and the person has none yet, the session is limited to setting it up (auth middleware).
 */
export async function beginTaskflowSignIn(userId: string, method: SignInMethod): Promise<SignInSession | TwoFactorChallenge> {
  const user = await signInCheckedUser(userId);
  // An authenticator app or a passkey (AUT-176) is the second step.
  if (user.twoFactorEnabled || (user.passkeyCount ?? 0) > 0) {
    const trustProvider = method === 'sso' && (await getPlatformSettings()).ssoTrustsProviderMfa;
    if (!trustProvider) {
      const methods = [...(user.twoFactorEnabled ? ['totp'] : []), ...((user.passkeyCount ?? 0) > 0 ? ['passkey'] : [])];
      return { user: { twoFactorRequired: true, challengeToken: issueChallenge(userId), methods }, tokens: undefined };
    }
  }
  return completeTaskflowLogin(userId);
}

/** Final step of staff sign-in (after password, and 2FA when enabled). */
export async function completeTaskflowLogin(userId: string): Promise<SignInSession> {
  await signInCheckedUser(userId);
  const tfUser = await User.findById(userId).lean();
  if (!tfUser) throw new ApiError(401, 'User not found');
  const authUser = await toAuthUser(tfUser as unknown as IUser & { roleId?: unknown; mustChangePassword?: boolean });
  const { activeOrganizationId, organizations } = await buildTaskflowSession(userId);
  const tokens = await signTokens(userId, 'taskflow', { activeOrganizationId });
  // A browser this account hasn't used before gets an email (AUT-178).
  await noteSignIn(userId, 'taskflow');
  return { user: { ...authUser, userType: 'taskflow', activeOrganizationId, organizations }, tokens };
}

export async function login(input: LoginInput, ctx: { ip?: string } = {}): Promise<{ user: AuthUser | Record<string, unknown>; tokens: AuthTokens }> {
  if (!isEmailPasswordAuthEnabled()) {
    throw new ApiError(403, 'Email/password authentication is disabled. Use single sign-on.');
  }
  // The password is checked first, for every account and for none (AUT-173): until it matches, every failure gets the
  // same answer, status and roughly the same time, so the sign-in page can't be used to find out who has an account,
  // whose account is switched off, or who signs in with single sign-on.
  const emailNorm = input.email.toLowerCase().trim();
  const tfUser = await User.findOne({ email: emailNorm }).select('+password +lockedUntil').lean();
  if (tfUser) {
    const id = tfUser._id.toString();
    const serviceAccount = Boolean((tfUser as { isServiceAccount?: boolean }).isServiceAccount);
    const match = await passwordMatches(input.password, tfUser.password);
    // Locked after too many wrong passwords (AUT-172): refused even with the right password.
    assertNotLocked(tfUser as { lockedUntil?: Date | null });
    if (!match || serviceAccount) {
      if (tfUser.password && !serviceAccount) {
        const { locked } = await recordFailedSignIn(id, 'wrong_password', ctx.ip);
        if (locked) assertNotLocked((await User.findById(tfUser._id).select('+lockedUntil').lean()) as { lockedUntil?: Date | null });
      } else {
        logAudit({ userId: id, action: 'auth.login_failed', resourceType: 'auth', resourceId: id, meta: { email: emailNorm, reason: serviceAccount ? 'service_account' : 'no_password' } });
      }
      throw invalidSignIn();
    }
    // Only now, with the right password, does the answer say more.
    if ((tfUser as { enabled?: boolean }).enabled === false) {
      logAudit({ userId: id, action: 'auth.login_failed', resourceType: 'auth', resourceId: id, meta: { email: emailNorm, reason: 'account_disabled' } });
      throw new ApiError(401, 'Account is disabled');
    }
    // The workspace signs in with its own SSO only (AUT-177); break-glass people still use their password.
    const ssoOnly = await ssoOnlyConnectionFor(id);
    if (ssoOnly) {
      logAudit({ userId: id, action: 'auth.login_failed', resourceType: 'auth', resourceId: id, meta: { email: emailNorm, reason: 'sso_only', connection: ssoOnly.slug } });
      throw new ApiError(403, `Your organisation signs in with ${ssoOnly.name}. Use "Sign in with SSO".`, { code: 'SSO_ONLY', slug: ssoOnly.slug, startUrl: `/api/auth/sso/${ssoOnly.slug}/start` });
    }
    await clearFailedSignIns(id);
    // An expired password (AUT-175) still signs in, but must be changed before anything else.
    await markExpiredPassword(User, tfUser as { _id: unknown; passwordChangedAt?: Date | null; createdAt?: Date });
    // Password OK: the same last step as Google and Microsoft, which asks for the authenticator code when it is on.
    return (await beginTaskflowSignIn(id, 'password')) as SignInSession;
  }

  // Second, try CustomerUser collection
  const customerUser = await CustomerUser.findOne({ email: emailNorm })
    .select('+password +lockedUntil')
    .populate('roleId', 'permissions name')
    .lean();

  if (customerUser) {
    const cid = customerUser._id.toString();
    const match = await passwordMatches(input.password, customerUser.password);
    // Portal accounts pause after repeated wrong passwords too, with the same numbers as staff (AUT-320).
    assertNotLocked(customerUser as { lockedUntil?: Date | null });
    if (!match) {
      const { locked } = await recordFailedSignIn(cid, 'wrong_password', ctx.ip, 'customer');
      if (locked) assertNotLocked((await CustomerUser.findById(customerUser._id).select('+lockedUntil').lean()) as { lockedUntil?: Date | null });
      await slowRepeatedFailures(emailNorm);
      throw invalidSignIn();
    }
    await clearFailedSignIns(cid, 'customer');
    if (customerUser.status !== 'active') {
      logAudit({ action: 'auth.login_failed', resourceType: 'customer_user', resourceId: customerUser._id.toString(), meta: { email: emailNorm, reason: 'account_not_active', userType: 'customer' } });
      throw new ApiError(401, 'Account is not active');
    }
    // Password expiry applies to portal users too (AUT-175).
    if (passwordExpired(customerUser.passwordChangedAt ?? (customerUser as { createdAt?: Date }).createdAt, await passwordRules())) {
      await CustomerUser.updateOne({ _id: customerUser._id }, { $set: { mustChangePassword: true } });
      customerUser.mustChangePassword = true;
    }

    // Portal two-factor (AUT-176): the code is asked for before any tokens.
    const cu2 = customerUser as { twoFactorEnabled?: boolean; passkeyCount?: number };
    if (cu2.twoFactorEnabled || (cu2.passkeyCount ?? 0) > 0) {
      const methods = [...(cu2.twoFactorEnabled ? ['totp'] : []), ...((cu2.passkeyCount ?? 0) > 0 ? ['passkey'] : [])];
      return { user: { twoFactorRequired: true, challengeToken: issueChallenge(customerUser._id.toString(), 'customer'), methods }, tokens: undefined as unknown as AuthTokens };
    }
    return completeCustomerLogin(customerUser._id.toString());
  }

  // No account with this email: the same work and the same answer (AUT-173), still recorded with the email (AUT-178).
  await passwordMatches(input.password, null);
  logAudit({ action: 'auth.login_failed', resourceType: 'auth', meta: { email: emailNorm, reason: 'unknown_email' } });
  await slowRepeatedFailures(emailNorm);
  throw invalidSignIn();
}

/** The one answer for every failed sign-in before the password matches (AUT-173). */
export const INVALID_SIGN_IN = 'Invalid email or password';
const invalidSignIn = () => new ApiError(401, INVALID_SIGN_IN);

/**
 * A bcrypt hash of nothing in particular, at the cost new accounts get (the user model hashes at 12), so an unknown
 * email or an account without a password takes as long to check as a real one.
 */
let dummyHash: Promise<string> | null = null;
const DUMMY_COST = 12;

/** Compares the password with the hash, or with the dummy hash when there is none. Always does the work once. */
export async function passwordMatches(password: unknown, hash: string | null | undefined): Promise<boolean> {
  dummyHash ??= bcrypt.hash(crypto.randomBytes(16).toString('hex'), DUMMY_COST);
  const real = typeof hash === 'string' && hash.startsWith('$2');
  const ok = await bcrypt.compare(String(password ?? ''), real ? hash : await dummyHash);
  return real && ok;
}

/**
 * Known staff accounts slow down after several wrong passwords (AUT-172). Unknown emails and portal users slow down
 * the same way, so the delay doesn't tell them apart.
 */
async function slowRepeatedFailures(email: string) {
  const { count } = await hitCounter(`login-failed:${crypto.createHash('sha256').update(email).digest('hex')}`, 15 * 60_000);
  const delay = failedSignInDelayMs(count);
  if (delay > 0 && process.env.NODE_ENV !== 'test') await new Promise((r) => setTimeout(r, delay));
}

/** Last step of a portal sign-in, after the password and, when it is on, the two-factor code (AUT-176). */
export async function completeCustomerLogin(customerUserId: string): Promise<SignInSession> {
  const customerUser = await CustomerUser.findById(customerUserId).populate('roleId', 'permissions name').lean();
  if (!customerUser) throw new ApiError(401, 'User not found');
  if (customerUser.status !== 'active') throw new ApiError(401, 'Account is not active');
  const org = await CustomerOrg.findById(customerUser.customerOrgId).select('slug name').lean();
  const tokens = await signTokens(customerUser._id.toString(), 'customer', { orgId: customerUser.customerOrgId.toString() });
  await noteSignIn(customerUser._id.toString(), 'customer');
  const role = customerUser.roleId as { _id?: unknown; permissions?: string[]; name?: string } | null;
  const customerPermissions: string[] = customerUser.isOrgAdmin
    ? [...ALL_CUSTOMER_PERMISSIONS]
    : effectiveCustomerPermissions(role?.permissions ?? [], customerUser.permissionOverrides);
  return {
    user: {
      id: customerUser._id.toString(),
      email: customerUser.email,
      name: customerUser.name,
      avatarUrl: customerUser.avatarUrl,
      userType: 'customer',
      orgId: customerUser.customerOrgId.toString(),
      orgSlug: org?.slug ?? '',
      isOrgAdmin: customerUser.isOrgAdmin,
      customerPermissions,
      mustChangePassword: customerUser.mustChangePassword,
      twoFactorEnabled: Boolean((customerUser as { twoFactorEnabled?: boolean }).twoFactorEnabled),
    },
    tokens,
  };
}

export async function refresh(refreshToken: string): Promise<{ user: AuthUser | Record<string, unknown>; tokens: AuthTokens }> {
  const decoded = readRefreshToken(refreshToken);

  if (decoded.userType === 'customer') {
    const customerUser = await CustomerUser.findById(decoded.sub)
      .select('+refreshTokenJti')
      .populate('roleId', 'permissions name')
      .lean();

    if (!customerUser) {
      throw new ApiError(401, 'User not found');
    }
    if (customerUser.status !== 'active') {
      throw new ApiError(401, 'Account is not active');
    }
    const session = await nextSessionToken(decoded, customerUser.refreshTokenJti, 'customer');

    const org = await CustomerOrg.findById(customerUser.customerOrgId).select('slug name').lean();

    const tokens = await signTokens(
      customerUser._id.toString(),
      'customer',
      { orgId: customerUser.customerOrgId.toString() },
      session
    );

    const role = customerUser.roleId as { _id?: unknown; permissions?: string[]; name?: string } | null;
    const customerPermissions: string[] = customerUser.isOrgAdmin
      ? [...ALL_CUSTOMER_PERMISSIONS]
      : effectiveCustomerPermissions(role?.permissions ?? [], customerUser.permissionOverrides);

    return {
      user: {
        id: customerUser._id.toString(),
        email: customerUser.email,
        name: customerUser.name,
        avatarUrl: customerUser.avatarUrl,
        userType: 'customer',
        orgId: customerUser.customerOrgId.toString(),
        orgSlug: org?.slug ?? '',
        isOrgAdmin: customerUser.isOrgAdmin,
        customerPermissions,
        mustChangePassword: customerUser.mustChangePassword,
      },
      tokens,
    };
  }

  // Default: TF user
  const user = await User.findById(decoded.sub).select('+refreshTokenJti').lean();
  if (!user) {
    throw new ApiError(401, 'User not found');
  }
  const u = user as { enabled?: boolean; refreshTokenJti?: string | null };
  if (u.enabled === false) {
    throw new ApiError(401, 'Account is disabled');
  }
  const session = await nextSessionToken(decoded, u.refreshTokenJti, 'taskflow');

  const { activeOrganizationId, organizations } = await buildTaskflowSession(
    user._id.toString(),
    decoded.activeOrganizationId
  );
  const tokens = await signTokens(user._id.toString(), 'taskflow', { activeOrganizationId }, session);
  const authUser = await toAuthUser(user as unknown as IUser & { roleId?: unknown; mustChangePassword?: boolean });
  return {
    user: { ...authUser, userType: 'taskflow', activeOrganizationId, organizations },
    tokens,
  };
}

export async function me(userId: string, orgId?: string): Promise<AuthUser> {
  const user = await User.findById(userId).lean();
  if (!user) throw new ApiError(401, 'User not found');
  const u = user as { enabled?: boolean };
  if (u.enabled === false) {
    throw new ApiError(401, 'Account is disabled');
  }
  return toAuthUser(user as unknown as IUser & { roleId?: unknown; designation?: unknown; mustChangePassword?: boolean }, orgId);
}

export async function customerMe(customerUserId: string): Promise<Record<string, unknown>> {
  const customerUser = await CustomerUser.findById(customerUserId)
    .populate('roleId', 'permissions name')
    .lean();

  if (!customerUser) throw new ApiError(401, 'User not found');
  if (customerUser.status !== 'active') throw new ApiError(401, 'Account is not active');

  const org = await CustomerOrg.findById(customerUser.customerOrgId).select('slug name').lean();
  const role = customerUser.roleId as { _id?: unknown; permissions?: string[]; name?: string } | null;
  const customerPermissions: string[] = role?.permissions ?? [];

  return {
    id: customerUser._id.toString(),
    email: customerUser.email,
    name: customerUser.name,
    avatarUrl: customerUser.avatarUrl,
    userType: 'customer',
    orgId: customerUser.customerOrgId.toString(),
    orgSlug: org?.slug ?? '',
    orgName: org?.name ?? '',
    isOrgAdmin: customerUser.isOrgAdmin,
    customerPermissions,
    mustChangePassword: customerUser.mustChangePassword,
    createdAt: customerUser.createdAt?.toISOString(),
  };
}

/** The user after a password or two-factor change, and how many of their other sessions were ended (AUT-171). */
export type CredentialChangeResult = { user: AuthUser; signedOutSessions: number };

/**
 * When password expiry is on and the password is older than allowed, sets mustChangePassword, so the person is asked
 * for a new one right after signing in. Accounts from before the date was kept count from when they were created.
 */
export async function markExpiredPassword(model: { updateOne: (filter: object, update: object) => unknown }, user: { _id: unknown; passwordChangedAt?: Date | null; createdAt?: Date }) {
  const rules = await passwordRules();
  if (passwordExpired(user.passwordChangedAt ?? user.createdAt, rules)) await model.updateOne({ _id: user._id }, { $set: { mustChangePassword: true } });
}

type PasswordOwner = { email?: string; name?: string; password?: string | null; passwordHistory?: string[] | null };
/**
 * The fields to save for a new password, once it passes the rules (AUT-175): the hash, the history with the old
 * password at its front, and the date it was chosen.
 */
async function newPasswordFields(user: PasswordOwner, newPassword: string) {
  await assertPasswordAllowed(newPassword, { email: user.email, name: user.name, previous: [user.password, ...(user.passwordHistory ?? [])] });
  return { password: await bcrypt.hash(newPassword, SALT_ROUNDS), passwordHistory: await nextHistory(user.password, user.passwordHistory), passwordChangedAt: new Date() };
}

export async function setPassword(
  userId: string,
  newPassword: string,
  currentPassword?: string,
  keepSessionId?: string
): Promise<CredentialChangeResult> {
  if (!isEmailPasswordAuthEnabled()) {
    throw new ApiError(403, 'Password authentication is disabled.');
  }
  const user = await User.findById(userId).select('+password +passwordHistory').lean();
  if (!user) throw new ApiError(401, 'User not found');
  // If a password already exists, require the current one (prevents session-theft lock-in).
  if (user.password) {
    if (!currentPassword) {
      throw new ApiError(400, 'Current password is required');
    }
    const match = await bcrypt.compare(currentPassword, user.password);
    if (!match) throw new ApiError(401, 'Current password is incorrect');
  }
  await User.findByIdAndUpdate(userId, {
    $set: { ...(await newPasswordFields(user, newPassword)), mustChangePassword: false },
    $unset: { passwordResetToken: 1, passwordResetExpires: 1 },
  });
  // Anyone else signed in with the old password is signed out; this device stays signed in (AUT-171).
  const signedOutSessions = await authSessions.revokeAllSessions(userId, keepSessionId);
  const updated = await User.findById(userId).lean();
  if (!updated) throw new ApiError(500, 'User not found after update');
  return {
    user: await toAuthUser(updated as unknown as IUser & { roleId?: unknown; mustChangePassword?: boolean }),
    signedOutSessions,
  };
}

export async function changePassword(
  userId: string,
  currentPassword: string,
  newPassword: string,
  keepSessionId?: string
): Promise<CredentialChangeResult> {
  if (!isEmailPasswordAuthEnabled()) {
    throw new ApiError(403, 'Password authentication is disabled.');
  }
  const user = await User.findById(userId).select('+password +passwordHistory').lean();
  if (!user) throw new ApiError(401, 'User not found');
  if (!user.password) throw new ApiError(400, 'Set a password first or use single sign-on');
  const match = await bcrypt.compare(currentPassword, user.password);
  if (!match) throw new ApiError(401, 'Current password is incorrect');
  await User.findByIdAndUpdate(userId, {
    $set: { ...(await newPasswordFields(user, newPassword)), mustChangePassword: false },
    $unset: { passwordResetToken: 1, passwordResetExpires: 1 },
  });
  // Anyone else signed in with the old password is signed out; this device stays signed in (AUT-171).
  const signedOutSessions = await authSessions.revokeAllSessions(userId, keepSessionId);
  const updated = await User.findById(userId).lean();
  if (!updated) throw new ApiError(500, 'User not found after update');
  return {
    user: await toAuthUser(updated as unknown as IUser & { roleId?: unknown; mustChangePassword?: boolean }),
    signedOutSessions,
  };
}

export async function forgotPassword(email: string): Promise<void> {
  if (!isEmailPasswordAuthEnabled()) {
    throw new ApiError(403, 'Password authentication is disabled.');
  }
  const emailNorm = email.toLowerCase().trim();
  if (!emailNorm) return;

  const user = await User.findOne({
    $or: [{ email: emailNorm }, { providerEmail: emailNorm }],
    enabled: { $ne: false },
  }).lean();

  if (!user) {
    console.warn('[auth] forgot-password: no enabled account matched requested email');
    logAudit({ action: 'auth.password_reset_requested', resourceType: 'auth', meta: { email: emailNorm, matched: false } });
    return;
  }
  logAudit({ userId: String(user._id), action: 'auth.password_reset_requested', resourceType: 'auth', resourceId: String(user._id), meta: { email: emailNorm, matched: true } });

  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + 60 * 60 * 1000);
  await User.findByIdAndUpdate(user._id, {
    $set: { passwordResetToken: hashToken(token), passwordResetExpires: expires },
  });

  const appBase = (env.frontendUrl || env.appUrl).replace(/\/$/, '');
  const resetLink = `${appBase}/reset-password?token=${encodeURIComponent(token)}`;
  const to = String(user.email || emailNorm).trim();

  try {
    await sendForgotPasswordEmail(to, {
      name: user.name,
      appUrl: appBase,
      resetLink,
    });
    console.info('[auth] forgot-password: reset email queued', { userId: String(user._id) });
  } catch (err) {
    console.error('[auth] forgot-password: email send failed', {
      userId: String(user._id),
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function resetPassword(token: string, newPassword: string): Promise<AuthUser> {
  if (!isEmailPasswordAuthEnabled()) {
    throw new ApiError(403, 'Password authentication is disabled.');
  }
  const user = await User.findOne({
    passwordResetToken: hashToken(token),
    passwordResetExpires: { $gt: new Date() },
  })
    .select('+password +passwordHistory +passwordResetToken +passwordResetExpires')
    .lean();
  if (!user) throw new ApiError(400, 'Invalid or expired reset token');
  await User.findByIdAndUpdate(user._id, {
    $set: { ...(await newPasswordFields(user, newPassword)), mustChangePassword: false, ...unlockUpdate },
    $unset: { passwordResetToken: 1, passwordResetExpires: 1 },
  });
  // Whoever had the old password is signed out everywhere (AUT-76).
  await authSessions.revokeAllSessions(String(user._id));
  const updated = await User.findById(user._id).lean();
  if (!updated) throw new ApiError(500, 'User not found after update');
  return toAuthUser(updated as unknown as IUser & { roleId?: unknown; designation?: unknown; mustChangePassword?: boolean });
}

export async function updateProfile(
  userId: string,
  input: { name?: string; avatarUrl?: string }
): Promise<AuthUser> {
  const user = await User.findById(userId).lean();
  if (!user) throw new ApiError(401, 'User not found');
  const update: Record<string, unknown> = {};
  if (input.name !== undefined) update.name = input.name;
  if (input.avatarUrl !== undefined) update.avatarUrl = input.avatarUrl === '' ? null : input.avatarUrl;
  if (Object.keys(update).length === 0) {
    return toAuthUser(user as unknown as IUser & { roleId?: unknown; designation?: unknown; mustChangePassword?: boolean });
  }
  const updated = await User.findByIdAndUpdate(userId, { $set: update }, { new: true }).lean();
  if (!updated) throw new ApiError(500, 'User not found after update');
  return toAuthUser(updated as unknown as IUser & { roleId?: unknown; designation?: unknown; mustChangePassword?: boolean });
}

type MicrosoftTokenResponse = {
  token_type?: string;
  scope?: string;
  expires_in?: number;
  ext_expires_in?: number;
  access_token?: string;
  id_token?: string;
  refresh_token?: string;
  error?: string;
  error_description?: string;
};

/**
 * Legacy Microsoft sign-in (the login page's own redirect). Follows the same rules as the Passport route (AUT-169,
 * AUT-170): the account is found by Microsoft's object id and directory from the ID token, only allowed directories
 * may sign in, and two-factor is asked for like any other sign-in.
 */
export async function microsoftSso(input: MicrosoftSsoInput): Promise<SignInSession | TwoFactorChallenge> {
  ensureMicrosoftConfigured();
  const {
    assertAllowedMicrosoftRedirectUri,
    consumeMicrosoftOAuthState,
  } = await import('./microsoftOAuthState');
  const code = input.code;
  let redirectUri = input.redirectUri || env.azureRedirectUri || env.appUrl;
  if (input.state) {
    const bound = await consumeMicrosoftOAuthState(input.state);
    if (!bound) throw new ApiError(400, 'Invalid or expired OAuth state');
    redirectUri = bound;
  }
  redirectUri = assertAllowedMicrosoftRedirectUri(redirectUri);

  const params = new URLSearchParams();
  params.set('client_id', env.azureAdClientId);
  params.set('client_secret', env.azureAdClientSecret);
  params.set('grant_type', 'authorization_code');
  params.set('code', code);
  params.set('redirect_uri', redirectUri);
  params.set('scope', 'openid profile email offline_access');

  const tokenRes = await fetchJson<MicrosoftTokenResponse>(env.msTokenEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  });

  if (!tokenRes.ok || !tokenRes.data?.access_token) {
    const msg = tokenRes.data?.error_description || tokenRes.data?.error || tokenRes.text || 'Token exchange failed';
    throw new ApiError(401, `Microsoft SSO failed: ${msg}`);
  }

  // Straight from Microsoft's token endpoint, so its claims can be read here.
  const identity = readMicrosoftIdToken(tokenRes.data.id_token);
  if (!identity) throw new ApiError(401, 'Microsoft SSO failed: Microsoft did not return who signed in');
  if (!identity.email) throw new ApiError(400, 'Microsoft SSO failed: email not returned by Microsoft');

  const user = await findOrCreateOAuthUser({
    provider: 'microsoft',
    providerId: identity.oid,
    tenantId: identity.tid,
    email: identity.email,
    name: identity.name?.trim() || identity.email.split('@')[0],
  });
  return beginTaskflowSignIn(String(user._id), 'sso');
}

export async function microsoftSsoAuthorizeUrl(input: { redirectUri?: string } = {}): Promise<{ url: string; state: string }> {
  ensureMicrosoftConfigured();
  const {
    assertAllowedMicrosoftRedirectUri,
    createMicrosoftOAuthState,
  } = await import('./microsoftOAuthState');

  const redirectUri = assertAllowedMicrosoftRedirectUri(
    input.redirectUri || env.azureRedirectUri || env.appUrl
  );
  const tenantId = env.azureAdTenantId || 'common';

  const state = await createMicrosoftOAuthState(redirectUri);
  const url = new URL(`https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/authorize`);
  url.searchParams.set('client_id', env.azureAdClientId);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_mode', 'query');
  url.searchParams.set('scope', 'openid profile email offline_access');
  url.searchParams.set('state', state);

  return { url: url.toString(), state };
}

export async function findOrCreateOAuthUser(dto: {
  provider: 'google' | 'microsoft';
  providerId: string;
  email: string;
  name: string;
  avatarUrl?: string | null;
  /** Microsoft only: the account's directory (tid). The account is the pair providerId (oid) + tenantId (AUT-169). */
  tenantId?: string;
  /** Google only: Google says the email is the account owner's (email_verified). */
  emailVerified?: boolean;
}): Promise<IUser> {
  const emailNorm = dto.email.toLowerCase().trim();
  const microsoft = dto.provider === 'microsoft';
  const field = microsoft ? 'microsoftId' : 'googleId';
  const provEnum = microsoft ? AuthProvider.MICROSOFT : AuthProvider.GOOGLE;
  const tenantId = dto.tenantId?.toLowerCase().trim();
  // Only directories this server allows; checked before anything is looked up or linked.
  if (microsoft) await assertMicrosoftTenantAllowed(tenantId);

  let user = await User.findOne({ [field]: dto.providerId }).exec();
  if (user) {
    const updates: Record<string, unknown> = {};
    if (microsoft) {
      // The same object id from another directory is another account.
      if (user.microsoftTenantId && user.microsoftTenantId !== tenantId) {
        throw new ApiError(403, 'This Microsoft account belongs to another organisation', { code: 'SSO_TENANT_NOT_ALLOWED' });
      }
      if (!user.microsoftTenantId) updates.microsoftTenantId = tenantId;
    }
    if (dto.avatarUrl != null && user.avatarUrl !== dto.avatarUrl) updates.avatarUrl = dto.avatarUrl;
    if (user.providerEmail !== emailNorm) updates.providerEmail = emailNorm;
    if (Object.keys(updates).length > 0) {
      await User.findByIdAndUpdate(user._id, { $set: updates });
      user = (await User.findById(user._id).exec())!;
    }
    return user;
  }

  const linkFields = { [field]: dto.providerId, providerEmail: emailNorm, ...(microsoft ? { microsoftTenantId: tenantId } : {}) };
  const byEmail = await User.findOne({ email: emailNorm }).exec();
  if (byEmail) {
    // An existing account is linked only when the provider vouches for the email: Google when it has verified it,
    // Microsoft when the directory is one this server allows (checked above). Otherwise anyone could take it over by
    // giving their own account that email.
    // It can still be linked once the person proves the account is theirs, with its password or an emailed link (AUT-316).
    const offerProof = async (message: string) => {
      const { createPendingLink } = await import('./signInConnections');
      const linkToken = await createPendingLink(String(byEmail._id), { provider: dto.provider, providerId: dto.providerId, email: emailNorm, tenantId });
      return new ApiError(403, message, { code: 'SSO_LINK_PROOF', linkToken });
    };
    if (!microsoft && dto.emailVerified !== true) {
      throw await offerProof('Google has not verified this email address, so prove the existing account is yours to connect it.');
    }
    if (byEmail.provider === AuthProvider.LOCAL) {
      await User.findByIdAndUpdate(byEmail._id, { $set: { ...linkFields, provider: provEnum } });
      return (await User.findById(byEmail._id).exec())!;
    }
    if (byEmail.provider !== provEnum && !byEmail.get(field)) {
      throw await offerProof(`This account signs in another way. Prove it is yours to connect ${microsoft ? 'Microsoft' : 'Google'}.`);
    }
    // Already linked to another account of the same provider: never move the link silently.
    if (byEmail.get(field)) throw new ApiError(409, `This email is already linked to another ${microsoft ? 'Microsoft' : 'Google'} account`);
    await User.findByIdAndUpdate(byEmail._id, { $set: linkFields });
    return (await User.findById(byEmail._id).exec())!;
  }

  if (!isPublicSignupEnabled()) {
    throw new ApiError(403, 'Account does not exist. Contact an administrator for access.');
  }

  await assertUserSeatAvailable('User limit reached. Cannot create new user via SSO.');
  const ssoAssignment = await defaultRoleAssignment();
  const created = await User.create({
    roleId: ssoAssignment.roleId,
    email: emailNorm,
    name: dto.name?.trim() || emailNorm.split('@')[0],
    password: null,
    provider: provEnum,
    ...linkFields,
    avatarUrl: dto.avatarUrl ?? null,
    role: 'user',
    userType: UserType.TASKFLOW,
    permissions: ssoAssignment.permissions,
    mustChangePassword: false,
  });
  return created;
}

export function isPublicSignupEnabled(): boolean {
  return Boolean(env.isPublicSignupEnabled);
}

export function isEmailPasswordAuthEnabled(): boolean {
  return Boolean(env.isEmailPasswordAuthEnabled);
}

export function getPublicAuthConfig() {
  return {
    /** AUT-247: the product's name, for the sign-in page and titles before anyone signs in. */
    productName: PRODUCT_NAME,
    signupEnabled: isPublicSignupEnabled(),
    emailPasswordEnabled: isEmailPasswordAuthEnabled(),
    providers: {
      google: Boolean(env.googleClientId && env.googleClientSecret),
      microsoft: Boolean(env.azureAdClientId && env.azureAdClientSecret),
    },
  };
}

export async function ideAuthStart(input: { redirectUri: string; state: string }): Promise<{ authorizeUrl: string; sid: string }> {
  if (!isAllowedIdeRedirectUri(input.redirectUri)) {
    throw new ApiError(400, 'Invalid redirect URI for IDE login');
  }
  let session;
  try {
    session = await createIdeSession(input);
  } catch (e) {
    const msg = e instanceof Error ? e.message : '';
    if (msg === 'INVALID_REDIRECT_URI') throw new ApiError(400, 'Invalid redirect URI for IDE login');
    if (msg === 'INVALID_STATE') throw new ApiError(400, 'Invalid state');
    throw e;
  }
  const authorizeUrl = `${env.frontendUrl.replace(/\/$/, '')}/auth/ide?sid=${encodeURIComponent(session.sid)}`;
  return { authorizeUrl, sid: session.sid };
}

export async function ideAuthApprove(sid: string, userId: string): Promise<{ code: string; redirectUri: string; state: string }> {
  try {
    return await approveIdeSession(sid, userId);
  } catch (e) {
    const msg = e instanceof Error ? e.message : '';
    if (msg === 'SESSION_NOT_FOUND') throw new ApiError(404, 'IDE login session not found or expired');
    throw e;
  }
}

export async function ideAuthExchange(input: {
  code: string;
  state: string;
}): Promise<{ user: AuthUser | Record<string, unknown>; tokens: AuthTokens }> {
  let userId: string;
  try {
    ({ userId } = await exchangeIdeCode(input.code, input.state));
  } catch (e) {
    const msg = e instanceof Error ? e.message : '';
    if (msg === 'STATE_MISMATCH') throw new ApiError(400, 'State mismatch');
    if (msg === 'CODE_USED') throw new ApiError(400, 'Code already used');
    if (msg === 'EXPIRED') throw new ApiError(400, 'IDE login code expired');
    throw new ApiError(400, 'Invalid IDE login code');
  }

  const user = await User.findById(userId).lean();
  if (!user) throw new ApiError(401, 'User not found');
  const u = user as { enabled?: boolean };
  if (u.enabled === false) throw new ApiError(401, 'Account is disabled');

  const { activeOrganizationId, organizations } = await buildTaskflowSession(user._id.toString());
  const tokens = await signTokens(user._id.toString(), 'taskflow', { activeOrganizationId });
  const authUser = await toAuthUser(user as unknown as IUser & { roleId?: unknown; mustChangePassword?: boolean });
  return {
    user: { ...authUser, userType: 'taskflow', activeOrganizationId, organizations },
    tokens,
  };
}
