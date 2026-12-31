import { signInPolicyFor } from '../modules/platformSettings/platformSettings.service';
import { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import { ApiError } from '../utils/ApiError';
import { env } from '../config/env';
import { User } from '../modules/auth/user.model';
import { CustomerUser } from '../modules/customer-portal/customer-user/customerUser.model';
import { portalTwoFactorBlock } from '../modules/customer-portal/customer-auth/portalTwoFactor';
import type { AuthPayload } from '../types/express';
import { resolveEffectiveGlobalPermissions } from '../modules/auth/effectivePermissions';
import { mergeTaskflowPermissionFloor } from '../modules/auth/permissionMerge';
import { effectiveCustomerPermissions } from '../shared/constants/legacyPermissionMap';
import { OrganizationMember } from '../modules/organizations/organizationMember.model';
import { API_TOKEN_PREFIX, resolveApiToken } from '../modules/apiTokens/apiToken.service';
import {
  assertAccessTokenClaims,
  type JwtAuthClaims,
} from './assertAccessToken';
import { authenticateInternal, hasInternalKey } from './internalAuth';
import { permissionsFor, type PermissionSubject } from '../modules/auth/accessProfile';
import { ARCHIVED_MESSAGE, isWorkspaceAdmin, isWorkspaceArchived, writableWhileArchived } from '../modules/organizations/workspaceStatus';
import { readAutomationClaims, withAutomationCause } from '../utils/automationContext';
import { isSessionLive } from '../modules/auth/sessionLiveness';

export async function authMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  // First-party WhatsApp PA on the private network (no user token involved).
  if (hasInternalKey(req)) {
    try {
      next((await authenticateInternal(req, res, authenticateStaffUser)) ?? undefined);
    } catch (err) {
      next(err instanceof ApiError ? err : new ApiError(401, 'Internal authentication failed'));
    }
    return;
  }

  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined;

  if (!token) {
    next(new ApiError(401, 'Authentication required'));
    return;
  }

  if (token.startsWith(API_TOKEN_PREFIX)) {
    try {
      const apiToken = await resolveApiToken(token);
      if (!apiToken) {
        next(new ApiError(401, 'Invalid, expired or revoked API token'));
        return;
      }
      (req as Request & { viaApiToken?: boolean }).viaApiToken = true;
      (req as Request & { apiTokenReadOnly?: boolean }).apiTokenReadOnly = apiToken.readOnly === true;
      // Read-only tokens may only read. The MCP endpoint itself is exempt: it speaks JSON-RPC over POST,
      // hides write tools for these tokens, and its loopback calls are checked here like any other request.
      if (apiToken.readOnly && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !/^\/api\/mcp\/?(\?|$)/.test(req.originalUrl)) {
        next(new ApiError(403, 'This API token is read-only'));
        return;
      }
      const err = await authenticateStaffUser(req, String(apiToken.userId), apiToken.organizationId ? String(apiToken.organizationId) : undefined);
      next(err ?? undefined);
    } catch {
      next(new ApiError(401, 'Invalid API token'));
    }
    return;
  }

  try {
    const decoded = jwt.verify(token, env.jwtSecret) as JwtAuthClaims;
    // An automation's own request (AUT-105). What it sets off is marked, so it can't go round in a loop.
    const automation = readAutomationClaims(decoded);
    if (automation) {
      const { authenticateAutomation } = await import('../modules/automations/automations.identity');
      const refused = await authenticateAutomation(req, automation);
      if (refused) next(refused);
      else withAutomationCause({ runId: automation.runId, chain: automation.chain }, () => next());
      return;
    }
    assertAccessTokenClaims(decoded);
    // Which sign-in session this is, so a password change can keep it and end the others (AUT-171).
    if (typeof decoded.sid === 'string') {
      // A signed-out or ended session's access token is refused at once, not when it expires (AUT-319). Tokens from
      // before sessions (no sid) are let through, as refresh does; they expire within the hour.
      if (!(await isSessionLive(decoded.sid, String(decoded.sub ?? '')))) {
        next(new ApiError(401, 'Your session has ended. Please sign in again.'));
        return;
      }
      req.authSessionId = decoded.sid;
    }

    if (decoded.userType === 'customer') {
      const customerUser = await CustomerUser.findById(decoded.sub).populate('roleId', 'permissions').lean();
      if (!customerUser) {
        next(new ApiError(401, 'User not found'));
        return;
      }
      if (customerUser.status !== 'active') {
        next(new ApiError(401, 'Account is not active'));
        return;
      }
      // Portal two-factor required and not set up yet (AUT-176).
      const twoFactorBlock = await portalTwoFactorBlock(customerUser, req.originalUrl);
      if (twoFactorBlock) {
        next(twoFactorBlock);
        return;
      }

      const role = customerUser.roleId as { _id?: unknown; permissions?: string[] } | null | undefined;
      let permissions = effectiveCustomerPermissions(role?.permissions ?? [], customerUser.permissionOverrides);

      // Notification/Inbox permissions are always granted to customer users in this unified middleware
      const defaultInboxPerms = [
        'inbox.inbox.read',
        'inbox.inbox.list',
        'inbox.notification.read',
        'inbox.notification.list',
        'inbox.notification.mark_read',
        'inbox.notification.mark_all_read',
      ];
      for (const p of defaultInboxPerms) {
        if (!permissions.includes(p)) permissions.push(p);
      }

      req.user = {
        id: customerUser._id.toString(),
        email: customerUser.email,
        name: customerUser.name,
        // Never map customer org admins to platform 'admin'
        role: customerUser.isOrgAdmin ? 'customer_org_admin' : 'customer_user',
        userType: 'customer',
        permissions,
        mustChangePassword: customerUser.mustChangePassword,
      } as AuthPayload;

      // Also populate req.customerUser for customer-specific routes if needed
      req.customerUser = {
        id: customerUser._id.toString(),
        email: customerUser.email,
        name: customerUser.name,
        orgId: customerUser.customerOrgId.toString(),
        isOrgAdmin: customerUser.isOrgAdmin,
        permissions,
        mustChangePassword: customerUser.mustChangePassword,
      };

      next();
      return;
    }

    const err = await authenticateStaffUser(req, decoded.sub!, decoded.activeOrganizationId);
    next(err ?? undefined);
  } catch (err) {
    if (err instanceof ApiError) {
      next(err);
      return;
    }
    next(new ApiError(401, 'Invalid or expired token'));
  }
}

/** Load a staff user, resolve permissions and the active workspace onto `req`. Returns an error instead of throwing. */
export async function authenticateStaffUser(req: Request, userId: string, tokenOrgId?: string): Promise<ApiError | null> {
    const user = await User.findById(userId).lean();
    if (!user) {
      return new ApiError(401, 'User not found');
    }
    // Service accounts only ever authenticate through the internal key.
    if ((user as { isServiceAccount?: boolean }).isServiceAccount) {
      return new ApiError(401, 'Service accounts cannot use user tokens');
    }
    const u = user as { enabled?: boolean };
    if (u.enabled === false) {
      return new ApiError(401, 'Account is disabled');
    }
    const roleIdStr =
      user.roleId && typeof user.roleId === 'object' && '_id' in user.roleId
        ? (user.roleId as { _id: { toString(): string } })._id.toString()
        : user.roleId
          ? String(user.roleId)
          : undefined;
    req.user = {
      id: user._id.toString(),
      email: user.email,
      name: user.name,
      role: user.role,
      roleId: roleIdStr,
      permissions: [],
      mustChangePassword: user.mustChangePassword ?? false,
      userType: 'taskflow',
    } as AuthPayload;

    const userOid = user._id;
    const headerOrg = (req.headers['x-organization-id'] as string | undefined)?.trim();
    let activeOrganizationId: string | undefined;

    // An archived workspace is open only to its admins, read-only (AUT-340).
    const usable = async (orgId: string) => !(await isWorkspaceArchived(orgId)) || (await isWorkspaceAdmin(String(userOid), orgId));

    if (headerOrg && mongoose.Types.ObjectId.isValid(headerOrg)) {
      const ok = await OrganizationMember.exists({
        organization: headerOrg,
        user: userOid,
        status: 'active',
      });
      if (ok && (await usable(headerOrg))) activeOrganizationId = headerOrg;
    }
    if (!activeOrganizationId && tokenOrgId && mongoose.Types.ObjectId.isValid(tokenOrgId)) {
      const ok = await OrganizationMember.exists({
        organization: tokenOrgId,
        user: userOid,
        status: 'active',
      });
      if (ok) {
        // A token or MCP connection made for a workspace never moves to another one.
        if (!(await usable(tokenOrgId))) return new ApiError(403, ARCHIVED_MESSAGE);
        activeOrganizationId = tokenOrgId;
      }
    }
    if (!activeOrganizationId) {
      const rows = await OrganizationMember.find({ user: userOid, status: 'active' })
        .sort({ createdAt: 1 })
        .select('organization')
        .lean();
      for (const m of rows) {
        if (m?.organization && !(await isWorkspaceArchived(String(m.organization)))) {
          activeOrganizationId = String(m.organization);
          break;
        }
      }
    }
    // Admins in an archived workspace can look, export and restore, but not change anything else.
    if (activeOrganizationId && (await isWorkspaceArchived(activeOrganizationId)) && !writableWhileArchived(req.method, req.originalUrl)) {
      return new ApiError(423, `${ARCHIVED_MESSAGE}: restore it to make changes`);
    }
    req.activeOrganizationId = activeOrganizationId;
    // When they were last here, for the members page (AUT-346); written at most every ten minutes.
    if (activeOrganizationId) {
      void OrganizationMember.updateOne(
        { organization: activeOrganizationId, user: userOid, $or: [{ lastActiveAt: { $exists: false } }, { lastActiveAt: { $lt: new Date(Date.now() - 10 * 60_000) } }] },
        { $set: { lastActiveAt: new Date() } }
      ).catch(() => undefined);
    }
    // Role (and what it builds on), the team and level rules of this workspace, personal grants and revokes.
    req.user!.permissions = await permissionsFor(user as PermissionSubject, activeOrganizationId);

    // Workspace policy: no 2FA yet → only the auth endpoints (to set it up) are allowed.
    // A passkey counts as two-factor too (AUT-176).
    const u2 = user as { twoFactorEnabled?: boolean; passkeyCount?: number };
    if (!u2.twoFactorEnabled && !(u2.passkeyCount ?? 0) && !req.originalUrl.startsWith('/api/auth/')) {
      // Any workspace they belong to that requires it (AUT-191).
      const { requireTwoFactor } = await signInPolicyFor(String(user._id));
      if (requireTwoFactor) {
        return new ApiError(403, 'Two-factor authentication must be set up before continuing', { code: 'TWO_FACTOR_SETUP_REQUIRED' });
      }
    }
    return null;
}
