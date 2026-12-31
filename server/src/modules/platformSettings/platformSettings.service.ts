import { roleTreePermissions } from '../auth/accessProfile';
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { Role } from '../roles/role.model';
import { mergeTaskflowPermissionFloor } from '../auth/permissionMerge';
import { assertCanAssignRole, type GrantActor } from '../auth/grantGuard';
import { logAudit } from '../auditLogs/logAudit';
import { PlatformSettings } from './platformSettings.model';
import { cleanPasswordRules, type PasswordRules } from '../auth/passwordRules';
import { currentWorkspaceId, saveWorkspaceOverrides, workspaceOverrides, workspacesOf } from './workspaceSettings';
import { isPlatformAdmin } from '../auth/grantGuard';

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
    workspaceCreation: (doc?.workspaceCreation === 'everyone' ? 'everyone' : 'admins') as 'admins' | 'everyone',
  };
}

/** The install-wide values: the defaults every workspace starts from (AUT-191). */
export async function getInstallSettings() {
  if (cache && Date.now() - cache.at < 30_000) return cache.value;
  const value = await load();
  cache = { at: Date.now(), value };
  return value;
}

/** Settings each workspace keeps for itself (AUT-191); everything else is install-wide. */
export const WORKSPACE_SETTING_FIELDS = ['requireTwoFactor', 'sessionIdleHours', 'defaultRoleId'] as const;

/**
 * The settings in force for a workspace: its own values, then the install defaults (AUT-191). With no workspace
 * given, the workspace of the request in hand; outside a request, the install defaults.
 */
export async function getPlatformSettings(orgId: string | null | undefined = currentWorkspaceId()) {
  const install = await getInstallSettings();
  const own = await workspaceOverrides(orgId ?? undefined);
  if (!own) return install;
  return {
    ...install,
    ...(own.requireTwoFactor !== undefined ? { requireTwoFactor: own.requireTwoFactor } : {}),
    ...(own.sessionIdleHours !== undefined ? { sessionIdleHours: validIdleHours(own.sessionIdleHours) ?? install.sessionIdleHours } : {}),
    ...(own.defaultRoleId !== undefined ? { defaultRoleId: own.defaultRoleId } : {}),
  };
}

/** For the preferences page: what the workspace set itself, and what it follows from the install. */
export async function describePlatformSettings(orgId: string | undefined) {
  const own = await workspaceOverrides(orgId);
  return {
    ...(await getPlatformSettings(orgId ?? null)),
    workspaceId: orgId ?? null,
    workspaceFields: [...WORKSPACE_SETTING_FIELDS],
    setByWorkspace: WORKSPACE_SETTING_FIELDS.filter((f) => own && own[f] !== undefined),
    install: await getInstallSettings(),
  };
}

/**
 * What a person's sign-in has to meet (AUT-191): the strictest of the workspaces they belong to, so a workspace
 * that requires two-factor or a short idle timeout can't be dodged by signing in through another one.
 */
export async function signInPolicyFor(userId: string): Promise<{ requireTwoFactor: boolean; sessionIdleHours: number }> {
  const orgs = await workspacesOf(userId);
  if (!orgs.length) {
    const install = await getInstallSettings();
    return { requireTwoFactor: install.requireTwoFactor, sessionIdleHours: install.sessionIdleHours };
  }
  const each = await Promise.all(orgs.map((o) => getPlatformSettings(o)));
  return {
    requireTwoFactor: each.some((s) => s.requireTwoFactor),
    sessionIdleHours: Math.min(...each.map((s) => s.sessionIdleHours)),
  };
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
    workspaceCreation?: 'admins' | 'everyone';
  },
  actor: GrantActor,
  /** A workspace's own settings (AUT-191); without one, the install-wide defaults. */
  opts: { orgId?: string } = {}
) {
  const userId = actor.id;
  const $set: Record<string, unknown> = {};
  const orgId = opts.orgId;
  const current = await getPlatformSettings(orgId ?? null);
  if (input.defaultRoleId !== undefined) {
    if (input.defaultRoleId) {
      const role = mongoose.Types.ObjectId.isValid(input.defaultRoleId) ? await Role.findById(input.defaultRoleId).select('name permissions').lean() : null;
      if (!role) throw new ApiError(400, 'Role not found');
      // Everyone who signs up gets it, so it counts as giving it out.
      if (String(input.defaultRoleId) !== current.defaultRoleId) assertCanAssignRole(actor, { name: role.name, permissions: await roleTreePermissions([role._id]) }, { defaultRole: true });
      $set.defaultRoleId = new mongoose.Types.ObjectId(input.defaultRoleId);
    } else $set.defaultRoleId = null;
  }
  if (typeof input.requireTwoFactor === 'boolean') $set.requireTwoFactor = input.requireTwoFactor;
  if (typeof input.portalRequireTwoFactor === 'boolean') $set.portalRequireTwoFactor = input.portalRequireTwoFactor;
  if (input.workspaceCreation !== undefined) {
    if (!['admins', 'everyone'].includes(String(input.workspaceCreation))) throw new ApiError(400, 'Who may create workspaces must be admins or everyone');
    $set.workspaceCreation = input.workspaceCreation;
  }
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
  if (orgId) {
    // A workspace changes only its own settings; the rest stay install-wide (AUT-191).
    const others = Object.keys($set).filter((k) => !(WORKSPACE_SETTING_FIELDS as readonly string[]).includes(k));
    if (others.length) throw new ApiError(400, `These settings apply to the whole server and can only be changed there: ${others.join(', ')}`);
    if (!Object.keys($set).length) return getPlatformSettings(orgId);
    await saveWorkspaceOverrides(orgId, $set, userId);
    logAudit({ userId, action: 'platform.settings.update', resourceType: 'platform', resourceId: orgId, meta: { scope: 'workspace', workspaceId: orgId, before: pick(current, Object.keys($set)), after: { ...input } } });
    return getPlatformSettings(orgId);
  }
  if (userId && mongoose.Types.ObjectId.isValid(userId)) $set.updatedBy = new mongoose.Types.ObjectId(userId);
  const before = await getInstallSettings();
  await PlatformSettings.updateOne({ key: 'default' }, { $set, $setOnInsert: { key: 'default' } }, { upsert: true });
  logAudit({ userId, action: 'platform.settings.update', resourceType: 'platform', meta: { scope: 'install', before: pick(before, Object.keys(input)), after: { ...input } } });
  cache = null;
  return getInstallSettings();
}

const pick = (o: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.filter((k) => k in o).map((k) => [k, o[k]]));

/**
 * Who may change what (AUT-191): a workspace's own settings need the settings right in that workspace (the route
 * checks it); the install-wide defaults, and the settings that only exist install-wide, need a platform administrator.
 */
export function assertCanChangeInstallSettings(actor: GrantActor) {
  if (!isPlatformAdmin(actor)) throw new ApiError(403, 'Only a platform administrator can change settings for the whole server');
}

/**
 * Role + permissions for a user created without an explicit role (signup, SSO,
 * integrations). Comes from the configured default role — never a hard-coded one.
 */
export async function defaultRoleAssignment(orgId?: string | null): Promise<{ roleId: mongoose.Types.ObjectId | null; permissions: string[] }> {
  const { defaultRoleId } = await getPlatformSettings(orgId === undefined ? currentWorkspaceId() : orgId);
  if (!defaultRoleId) return { roleId: null, permissions: mergeTaskflowPermissionFloor([]) };
  const role = await Role.findById(defaultRoleId).select('permissions').lean();
  if (!role) return { roleId: null, permissions: mergeTaskflowPermissionFloor([]) };
  return {
    roleId: new mongoose.Types.ObjectId(defaultRoleId),
    permissions: mergeTaskflowPermissionFloor(await roleTreePermissions([defaultRoleId])),
  };
}

/** May this person create a workspace (AUT-344)? Platform admins always; others when the install allows it. */
export async function canCreateWorkspace(user: { role?: string | null }): Promise<boolean> {
  if (user.role === 'admin') return true;
  return (await getInstallSettings()).workspaceCreation === 'everyone';
}
