/**
 * AUT-176: two-factor for customer portal users. They set up an authenticator app like staff, with recovery codes.
 * Their own organisation's admin, or the workspace in Core → Security, can require it; until it is set up, a portal
 * user can only reach the sign-in and two-factor endpoints.
 */
import type { Request, Response } from 'express';
import { sendSecurityAlert } from '../../auth/securityAlerts';
import { asyncHandler } from '../../../utils/asyncHandler';
import { ApiError } from '../../../utils/ApiError';
import { logAudit } from '../../auditLogs/logAudit';
import { getPlatformSettings } from '../../platformSettings/platformSettings.service';
import * as twoFactor from '../../auth/twoFactor.service';
import * as passkeys from '../../auth/passkeys.service';
import { CustomerUser } from '../customer-user/customerUser.model';
import { completeCustomerLogin } from '../../auth/auth.service';
import { CustomerOrg } from '../customer-org/customerOrg.model';

/** Who requires it, if anyone: the workspace or the customer's own organisation. */
export async function portalTwoFactorRequiredBy(customerOrgId: unknown): Promise<'workspace' | 'organisation' | null> {
  if ((await getPlatformSettings()).portalRequireTwoFactor) return 'workspace';
  const org = await CustomerOrg.findById(customerOrgId).select('requireTwoFactor').lean();
  return org?.requireTwoFactor ? 'organisation' : null;
}

/** Paths a portal user without two-factor may still use when it is required: signing in, their profile and setting it up. */
export function allowedBeforeTwoFactor(url: string): boolean {
  return /^\/api\/(customer\/auth\/|auth\/(me|refresh|logout)\b)/.test(url);
}

/** The error a request gets when two-factor is required and not set up yet. */
export async function portalTwoFactorBlock(user: { customerOrgId: unknown; twoFactorEnabled?: boolean; passkeyCount?: number }, url: string): Promise<ApiError | null> {
  // A passkey meets the requirement as well as an authenticator app (AUT-323).
  if (user.twoFactorEnabled || (user.passkeyCount ?? 0) > 0 || allowedBeforeTwoFactor(url)) return null;
  const by = await portalTwoFactorRequiredBy(user.customerOrgId);
  return by ? new ApiError(403, 'Set up two-factor authentication on your profile before continuing', { code: 'TWO_FACTOR_SETUP_REQUIRED' }) : null;
}

const me = (req: Request) => req.customerUser!;
const ip = (req: Request) => (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.socket?.remoteAddress;

export const status = asyncHandler(async (req: Request, res: Response) => {
  const s = await twoFactor.status(me(req).id, 'customer');
  res.json({ success: true, data: { ...s, passkeys: await passkeys.listPasskeys(me(req).id, 'customer'), requiredBy: await portalTwoFactorRequiredBy(me(req).orgId) } });
});

export const setup = asyncHandler(async (req: Request, res: Response) => {
  res.json({ success: true, data: await twoFactor.beginSetup(me(req).id, 'customer') });
});

export const confirm = asyncHandler(async (req: Request, res: Response) => {
  const data = await twoFactor.confirmSetup(me(req).id, String(req.body?.code ?? ''), 'customer');
  void sendSecurityAlert(me(req).id, 'two_factor_on', 'customer');
  logAudit({ userId: me(req).id, action: 'portal.two_factor.enabled', resourceType: 'customer_user', resourceId: me(req).id, ip: ip(req) });
  res.json({ success: true, data });
});

export const disable = asyncHandler(async (req: Request, res: Response) => {
  const by = await portalTwoFactorRequiredBy(me(req).orgId);
  const hasPasskey = ((await CustomerUser.findById(me(req).id).select('passkeyCount').lean())?.passkeyCount ?? 0) > 0;
  if (by && !hasPasskey) throw new ApiError(403, by === 'workspace' ? 'Two-factor is required for everyone using this portal' : 'Your organisation requires two-factor authentication');
  const { changed, ...data } = await twoFactor.disable(me(req).id, String(req.body?.code ?? ''), 'customer');
  if (changed) void sendSecurityAlert(me(req).id, 'two_factor_off', 'customer');
  if (changed) logAudit({ userId: me(req).id, action: 'portal.two_factor.disabled', resourceType: 'customer_user', resourceId: me(req).id, ip: ip(req) });
  res.json({ success: true, data });
});

export const recoveryCodes = asyncHandler(async (req: Request, res: Response) => {
  const data = await twoFactor.regenerateRecoveryCodes(me(req).id, { code: req.body?.code, password: req.body?.password }, 'customer');
  logAudit({ userId: me(req).id, action: 'portal.two_factor.recovery_codes_regenerated', resourceType: 'customer_user', resourceId: me(req).id, ip: ip(req) });
  res.json({ success: true, data });
});

/** The code step of a portal sign-in. */
export const verify = asyncHandler(async (req: Request, res: Response) => {
  const { challengeToken, code } = (req.body ?? {}) as { challengeToken?: string; code?: string };
  if (!challengeToken || !code) throw new ApiError(400, 'challengeToken and code are required');
  const userId = await twoFactor.verifyChallenge(challengeToken, code, ip(req), 'customer');
  const result = await completeCustomerLogin(userId);
  logAudit({ userId, action: 'portal.login', resourceType: 'customer_user', resourceId: userId, meta: { twoFactor: true }, ip: ip(req) });
  res.json({ success: true, data: result });
});

/** The customer's own admin turns the requirement on or off for everyone in their organisation. */
export const setOrganisationRequirement = asyncHandler(async (req: Request, res: Response) => {
  if (!me(req).isOrgAdmin) throw new ApiError(403, 'Only your organisation admin can change this');
  if (typeof req.body?.required !== 'boolean') throw new ApiError(400, 'required must be true or false');
  await CustomerOrg.updateOne({ _id: me(req).orgId }, { $set: { requireTwoFactor: req.body.required } });
  logAudit({ userId: me(req).id, action: 'portal.two_factor.requirement', resourceType: 'customer_org', resourceId: me(req).orgId, meta: { required: req.body.required }, ip: ip(req) });
  res.json({ success: true, data: { required: req.body.required, requiredBy: await portalTwoFactorRequiredBy(me(req).orgId) } });
});

// ── Passkeys for portal users (AUT-323) ─────────────────────────────────────

export const passkeyList = asyncHandler(async (req: Request, res: Response) => {
  res.json({ success: true, data: await passkeys.listPasskeys(me(req).id, 'customer') });
});
export const passkeyOptions = asyncHandler(async (req: Request, res: Response) => {
  res.json({ success: true, data: await passkeys.registrationOptions(me(req).id, 'customer') });
});
export const passkeyRegister = asyncHandler(async (req: Request, res: Response) => {
  res.status(201).json({ success: true, data: await passkeys.registerPasskey(me(req).id, req.body ?? {}, ip(req), 'customer') });
});
export const passkeyRename = asyncHandler(async (req: Request, res: Response) => {
  res.json({ success: true, data: await passkeys.renamePasskey(me(req).id, req.params.id, req.body?.name, 'customer') });
});
/** The last passkey stays while two-factor is required and no authenticator app is on. */
export const passkeyRemove = asyncHandler(async (req: Request, res: Response) => {
  const by = await portalTwoFactorRequiredBy(me(req).orgId);
  const totp = (await CustomerUser.findById(me(req).id).select('twoFactorEnabled').lean())?.twoFactorEnabled;
  const keepOne = by && !totp ? 'Two-factor is required here. Set up an authenticator app or add another passkey before removing this one' : undefined;
  res.json({ success: true, data: await passkeys.removePasskey(me(req).id, req.params.id, ip(req), 'customer', keepOne) });
});
