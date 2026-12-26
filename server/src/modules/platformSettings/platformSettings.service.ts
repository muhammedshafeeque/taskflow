import { roleTreePermissions } from '../auth/accessProfile';
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { Role } from '../roles/role.model';
import { mergeTaskflowPermissionFloor } from '../auth/permissionMerge';
import { assertCanAssignRole, type GrantActor } from '../auth/grantGuard';
import { logAudit } from '../auditLogs/logAudit';
import { PlatformSettings } from './platformSettings.model';
import { cleanPasswordRules, type PasswordRules } from '../auth/passwordRules';

/** Sign-out after inactivity (AUT-76): 24 hours unless changed in Core → Preferences. */
export const DEFAULT_SESSION_IDLE_HOURS = 24;
export const SESSION_IDLE_HOURS_RANGE = { min: 1, max: 720 } as const;

function validIdleHours(v: unknown): number | null {
  const n = Number(v);
  return Number.isInteger(n) && n >= SESSION_IDLE_HOURS_RANGE.min && n <= SESSION_IDLE_HOURS_RANGE.max ? n : null;
}

/** Account lock after wrong passwords (AUT-172): 10 tries, then 15 minutes, unless changed in Core → Preferences. */
export const DEFAULT_LOGIN_LOCKOUT_ATTEMPTS = 10;
export const DEFAULT_LOGIN_LOCKOUT_MINUTES = 15;
export const LOGIN_LOCKOUT_ATTEMPTS_RANGE = { min: 0, max: 100 } as const;
export const LOGIN_LOCKOUT_MINUTES_RANGE = { min: 1, max: 1440 } as const;

function wholeIn(v: unknown, range: { min: number; max: number }): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isInteger(n) && n >= range.min && n <= range.max ? n : null;
}

const TENANT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const MAX_ALLOWED_TENANTS = 20;

/** Directory (tenant) ids as Microsoft shows them: one GUID each, from a list or text split on commas, spaces or lines. */
function cleanTenantList(input: string[] | string): string[] {
  const raw = Array.isArray(input) ? input : String(input ?? '').split(/[\s,;]+/);
  const ids = [...new Set(raw.map((t) => String(t ?? '').trim().toLowerCase()).filter(Boolean))];
  const bad = ids.filter((t) => !TENANT_ID.test(t));
  if (bad.length) throw new ApiError(400, `Not a Microsoft directory (tenant) id: ${bad.slice(0, 3).join(', ')}. Use the GUID shown in Microsoft Entra under Overview.`);
  if (ids.length > MAX_ALLOWED_TENANTS) throw new ApiError(400, `At most ${MAX_ALLOWED_TENANTS} Microsoft directories can be allowed`);
  return ids;
}

let cache: { at: number; value: Awaited<ReturnType<typeof load>> } | null = null;

async function load() {
  const doc = await PlatformSettings.findOne({ key: 'default' }).lean();
  return {
    defaultRoleId: doc?.defaultRoleId ? String(doc.defaultRoleId) : null,
    requireTwoFactor: Boolean(doc?.requireTwoFactor),
    sessionIdleHours: validIdleHours(doc?.sessionIdleHours) ?? DEFAULT_SESSION_IDLE_HOURS,
    microsoftAllowedTenants: (doc?.microsoftAllowedTenants ?? []).map((t) => String(t).toLowerCase()),
    ssoTrustsProviderMfa: Boolean(doc?.ssoTrustsProviderMfa),
    loginLockoutAttempts: wholeIn(doc?.loginLockoutAttempts, LOGIN_LOCKOUT_ATTEMPTS_RANGE) ?? DEFAULT_LOGIN_LOCKOUT_ATTEMPTS,
    loginLockoutMinutes: wholeIn(doc?.loginLockoutMinutes, LOGIN_LOCKOUT_MINUTES_RANGE) ?? DEFAULT_LOGIN_LOCKOUT_MINUTES,
    passwordRules: cleanPasswordRules(doc?.passwordRules as Partial<PasswordRules> | undefined),
    portalRequireTwoFactor: Boolean(doc?.portalRequireTwoFactor),
  };
}

export async function getPlatformSettings() {
  if (cache && Date.now() - cache.at < 30_000) return cache.value;
  const value = await load();
  cache = { at: Date.now(), value };
  return value;
}

export async function updatePlatformSettings(
  input: {
    defaultRoleId?: string | null;
    requireTwoFactor?: boolean;
    sessionIdleHours?: number;
    microsoftAllowedTenants?: string[] | string;
    ssoTrustsProviderMfa?: boolean;
    loginLockoutAttempts?: number;
    loginLockoutMinutes?: number;
    /** Only the fields sent change (AUT-175). */
    passwordRules?: Partial<PasswordRules>;
    portalRequireTwoFactor?: boolean;
  },
  actor: GrantActor
) {
  const userId = actor.id;
  const $set: Record<string, unknown> = {};
  if (input.defaultRoleId !== undefined) {
    if (input.defaultRoleId) {
      const role = mongoose.Types.ObjectId.isValid(input.defaultRoleId) ? await Role.findById(input.defaultRoleId).select('name permissions').lean() : null;
      if (!role) throw new ApiError(400, 'Role not found');
      // Everyone who signs up gets it, so it counts as giving it out.
      if (String(input.defaultRoleId) !== (await load()).defaultRoleId) assertCanAssignRole(actor, { name: role.name, permissions: await roleTreePermissions([role._id]) }, { defaultRole: true });
      $set.defaultRoleId = new mongoose.Types.ObjectId(input.defaultRoleId);
    } else $set.defaultRoleId = null;
  }
  if (typeof input.requireTwoFactor === 'boolean') $set.requireTwoFactor = input.requireTwoFactor;
  if (typeof input.portalRequireTwoFactor === 'boolean') $set.portalRequireTwoFactor = input.portalRequireTwoFactor;
  if (typeof input.ssoTrustsProviderMfa === 'boolean') $set.ssoTrustsProviderMfa = input.ssoTrustsProviderMfa;
  if (input.microsoftAllowedTenants !== undefined) $set.microsoftAllowedTenants = cleanTenantList(input.microsoftAllowedTenants);
  if (input.sessionIdleHours !== undefined) {
    const hours = validIdleHours(input.sessionIdleHours);
    if (hours === null) {
      throw new ApiError(400, `Sign out after inactivity must be a whole number of hours from ${SESSION_IDLE_HOURS_RANGE.min} to ${SESSION_IDLE_HOURS_RANGE.max}`);
    }
    $set.sessionIdleHours = hours;
  }
  if (input.loginLockoutAttempts !== undefined) {
    const n = wholeIn(input.loginLockoutAttempts, LOGIN_LOCKOUT_ATTEMPTS_RANGE);
    if (n === null) {
      throw new ApiError(400, `Lock after wrong passwords must be a whole number from ${LOGIN_LOCKOUT_ATTEMPTS_RANGE.min} (off) to ${LOGIN_LOCKOUT_ATTEMPTS_RANGE.max}`);
    }
    $set.loginLockoutAttempts = n;
  }
  if (input.loginLockoutMinutes !== undefined) {
    const n = wholeIn(input.loginLockoutMinutes, LOGIN_LOCKOUT_MINUTES_RANGE);
    if (n === null) {
      throw new ApiError(400, `Lock length must be a whole number of minutes from ${LOGIN_LOCKOUT_MINUTES_RANGE.min} to ${LOGIN_LOCKOUT_MINUTES_RANGE.max}`);
    }
    $set.loginLockoutMinutes = n;
  }
  if (input.passwordRules !== undefined) {
    if (!input.passwordRules || typeof input.passwordRules !== 'object') throw new ApiError(400, 'Password rules must be an object');
    $set.passwordRules = cleanPasswordRules({ ...(await load()).passwordRules, ...input.passwordRules }, true);
  }
  if (userId && mongoose.Types.ObjectId.isValid(userId)) $set.updatedBy = new mongoose.Types.ObjectId(userId);
  await PlatformSettings.updateOne({ key: 'default' }, { $set, $setOnInsert: { key: 'default' } }, { upsert: true });
  logAudit({ userId, action: 'platform.settings.update', resourceType: 'platform', meta: { ...input } });
  cache = null;
  return getPlatformSettings();
}

/**
 * Role + permissions for a user created without an explicit role (signup, SSO,
 * integrations). Comes from the configured default role — never a hard-coded one.
 */
export async function defaultRoleAssignment(): Promise<{ roleId: mongoose.Types.ObjectId | null; permissions: string[] }> {
  const { defaultRoleId } = await getPlatformSettings();
  if (!defaultRoleId) return { roleId: null, permissions: mergeTaskflowPermissionFloor([]) };
  const role = await Role.findById(defaultRoleId).select('permissions').lean();
  if (!role) return { roleId: null, permissions: mergeTaskflowPermissionFloor([]) };
  return {
    roleId: new mongoose.Types.ObjectId(defaultRoleId),
    permissions: mergeTaskflowPermissionFloor(await roleTreePermissions([defaultRoleId])),
  };
}
