/**
 * What someone may do: their role (and the roles it builds on), plus the roles their team and level bring in this
 * workspace (access rules), plus personal grants, minus personal revokes. Administrators hold everything.
 */
import mongoose from 'mongoose';
import { env } from '../../config/env';
import { ApiError } from '../../utils/ApiError';
import { Role } from '../roles/role.model';
import { AccessRule } from '../roles/accessRule.model';
import { ResourceTeam } from '../resources/models/resourceTeam.model';
import { HrmsEmployee } from '../hrms/models/hrmsEmployee.model';
import { holdPermission, type HeldPermissions, type PermissionSource } from '../../shared/constants/legacyPermissionMap';
import { resolveHeldPermissions } from './effectivePermissions';
import type { PermissionOverrides } from './permissionExceptions';
import { addPermissionFloor } from './permissionMerge';
import { assertCanAssignRole, assertCanGrant, type GrantActor } from './grantGuard';

type Id = mongoose.Types.ObjectId | string;
const MAX_DEPTH = 10;

// ── Role inheritance ─────────────────────────────────────────────────────

type RoleRoot = { id: Id | null | undefined; rule?: { id: string; name: string } };

/** Permissions of these roles and every role they build on, however deep (loops are ignored), and which role gives each. */
async function heldFromRoles(roots: RoleRoot[]): Promise<HeldPermissions> {
  type RoleDoc = { name?: string; permissions?: string[]; inherits?: unknown[] };
  const roles = new Map<string, RoleDoc>();
  const start = roots.filter((r) => r.id && mongoose.isValidObjectId(String(r.id)));
  let frontier = start.map((r) => String(r.id));
  for (let depth = 0; frontier.length && depth < MAX_DEPTH; depth++) {
    const ids = [...new Set(frontier)].filter((id) => !roles.has(id) && mongoose.isValidObjectId(id));
    if (!ids.length) break;
    const docs = await Role.find({ _id: { $in: ids } }).select('name permissions inherits').lean();
    for (const r of docs) roles.set(String(r._id), r as RoleDoc);
    frontier = docs.flatMap((r) => (r.inherits ?? []).map(String));
  }

  const held: HeldPermissions = new Map();
  for (const root of start) {
    const rootName = roles.get(String(root.id))?.name ?? '';
    const via = root.rule ? `Access rule "${root.rule.name}": role "${rootName}"` : `Role "${rootName}"`;
    const seen = new Set<string>();
    let level = [String(root.id)];
    while (level.length) {
      const next: string[] = [];
      for (const id of level) {
        const role = roles.get(id);
        if (!role || seen.has(id)) continue;
        seen.add(id);
        const own = id === String(root.id);
        const source: PermissionSource = {
          kind: root.rule ? 'access_rule' : own ? 'role' : 'inherited_role',
          id: `${root.rule?.id ?? ''}:${id}`,
          label: own ? via : `${via}, which builds on "${role.name ?? ''}"`,
        };
        for (const p of role.permissions ?? []) holdPermission(held, p, [source]);
        next.push(...(role.inherits ?? []).map(String));
      }
      level = next;
    }
  }
  return held;
}

/** Permissions of these roles and every role they build on. */
export async function roleTreePermissions(roleIds: Array<Id | null | undefined>): Promise<string[]> {
  return [...(await heldFromRoles(roleIds.map((id) => ({ id })))).keys()];
}

/** A role may build on others, but never (however indirectly) on itself, and only on roles that exist. */
export async function assertValidInherits(roleId: Id | null, inherits: unknown): Promise<mongoose.Types.ObjectId[]> {
  if (!Array.isArray(inherits)) throw new ApiError(400, 'inherits must be a list of roles');
  const ids = [...new Set(inherits.map(String))];
  if (ids.some((id) => !mongoose.isValidObjectId(id))) throw new ApiError(400, 'Unknown role in inherits');
  if (roleId && ids.includes(String(roleId))) throw new ApiError(400, 'A role cannot build on itself');
  if ((await Role.countDocuments({ _id: { $in: ids } })) !== ids.length) throw new ApiError(400, 'Unknown role in inherits');
  if (roleId) {
    let frontier = ids;
    const seen = new Set<string>();
    for (let depth = 0; frontier.length && depth < MAX_DEPTH; depth++) {
      if (frontier.includes(String(roleId))) throw new ApiError(400, 'That would make roles build on each other in a loop');
      frontier.forEach((id) => seen.add(id));
      frontier = (await Role.find({ _id: { $in: frontier } }).select('inherits').lean()).flatMap((r) => (r.inherits ?? []).map(String)).filter((id) => !seen.has(id));
    }
  }
  return ids.map((id) => new mongoose.Types.ObjectId(id));
}

// ── Team and level rules ─────────────────────────────────────────────────

type RuleDoc = { _id: unknown; name?: string; teamId?: unknown; level?: string | null; leadsOnly?: boolean; roleIds?: unknown[] };
const rulesCache = new Map<string, { at: number; rules: RuleDoc[] }>();
const CACHE_MS = 30_000;

export function forgetAccessRules(orgId?: Id): void {
  if (orgId) rulesCache.delete(String(orgId));
  else rulesCache.clear();
}

async function activeRules(orgId: Id): Promise<RuleDoc[]> {
  const key = String(orgId);
  const hit = rulesCache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.rules;
  const rules = await AccessRule.find({ taskflowOrganizationId: orgId, active: true }).select('name teamId level leadsOnly roleIds').lean();
  rulesCache.set(key, { at: Date.now(), rules: rules as RuleDoc[] });
  return rules as RuleDoc[];
}

type Facts = { teams: Array<{ id: string; lead: boolean }>; level: string | null };

/** Whether a rule applies to someone with these teams and level. */
export function ruleMatches(rule: Pick<RuleDoc, 'teamId' | 'level' | 'leadsOnly'>, facts: Facts): boolean {
  const teams = rule.teamId ? facts.teams.filter((t) => t.id === String(rule.teamId)) : facts.teams;
  if ((rule.teamId || rule.leadsOnly) && teams.length === 0) return false;
  if (rule.leadsOnly && !teams.some((t) => t.lead)) return false;
  if (rule.level && rule.level.toLowerCase() !== (facts.level ?? '').toLowerCase()) return false;
  return Boolean(rule.teamId || rule.level || rule.leadsOnly);
}

/** For everyone in the workspace, or just these people: the access rules that apply to them. */
async function rulesByUser(orgId: Id, userIds?: string[], rules?: RuleDoc[]): Promise<Map<string, RuleDoc[]>> {
  const out = new Map<string, RuleDoc[]>();
  const list = rules ?? (await activeRules(orgId));
  if (!list.length) return out;
  const only = userIds?.map((u) => new mongoose.Types.ObjectId(u));
  const [teams, employees] = await Promise.all([
    ResourceTeam.find({ taskflowOrganizationId: orgId, ...(only ? { memberIds: { $in: only } } : {}) }).select('memberIds leadId').lean(),
    HrmsEmployee.find({ taskflowOrganizationId: orgId, userId: only ? { $in: only } : { $ne: null }, status: { $ne: 'terminated' } }).select('userId level').lean(),
  ]);
  const facts = new Map<string, Facts>();
  const get = (u: string) => facts.get(u) ?? facts.set(u, { teams: [], level: null }).get(u)!;
  for (const t of teams) for (const m of t.memberIds ?? []) get(String(m)).teams.push({ id: String(t._id), lead: String(t.leadId ?? '') === String(m) });
  for (const e of employees) if (e.userId && e.level) get(String(e.userId)).level = e.level;
  for (const [user, f] of facts) {
    if (only && !userIds!.includes(user)) continue;
    const matching = list.filter((r) => ruleMatches(r, f));
    if (matching.length) out.set(user, matching);
  }
  return out;
}

/** The same people, with the roles those rules bring. */
export async function ruleRolesByUser(orgId: Id, userIds?: string[], rules?: RuleDoc[]): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  for (const [user, matching] of await rulesByUser(orgId, userIds, rules)) {
    const roles = new Set(matching.flatMap((r) => (r.roleIds ?? []).map(String)));
    if (roles.size) out.set(user, roles);
  }
  return out;
}

// ── Everything together ──────────────────────────────────────────────────

export type PermissionSubject = {
  _id: Id;
  role?: string;
  roleId?: unknown;
  mustChangePassword?: boolean;
  permissionOverrides?: PermissionOverrides;
};

const idOf = (v: unknown) => (v && typeof v === 'object' && '_id' in (v as object) ? (v as { _id: unknown })._id : v) as Id | null;

/**
 * Everything someone may do in this workspace, with where each permission comes from (AUT-98), and what personal
 * exceptions took away. `permissionsFor` is the same thing without the sources.
 */
export async function accessFor(user: PermissionSubject, orgId?: Id | null): Promise<{ held: HeldPermissions; revoked: HeldPermissions }> {
  const rules = orgId ? ((await rulesByUser(orgId, [String(user._id)])).get(String(user._id)) ?? []) : [];
  // AUT-347: with roles per workspace, the membership's role and grants in this workspace; else the account's.
  const own = orgId && env.workspaceRoles ? await membershipAccess(user._id, orgId) : null;
  const roleId = own?.roleId ?? idOf(user.roleId);
  const overrides = (own?.permissionOverrides ?? user.permissionOverrides) as PermissionOverrides | undefined;
  const fromRoles = await heldFromRoles([
    { id: roleId as Id | null },
    ...rules.flatMap((r) => (r.roleIds ?? []).map((id) => ({ id: String(id), rule: { id: String(r._id), name: r.name ?? '' } }))),
  ]);
  const { held, revoked } = resolveHeldPermissions({ fromRoles, role: user.role === 'admin' ? 'admin' : 'user', permissionOverrides: overrides });
  return { held: addPermissionFloor(held), revoked };
}

/** The role and grants a person holds in one workspace (AUT-347). */
async function membershipAccess(userId: Id, orgId: Id): Promise<{ roleId: unknown; permissionOverrides?: unknown } | null> {
  const { OrganizationMember } = await import('../organizations/organizationMember.model');
  const m = await OrganizationMember.findOne({ organization: orgId, user: userId, status: 'active' }).select('roleId permissionOverrides').lean();
  if (!m) return null;
  return { roleId: m.roleId ?? null, permissionOverrides: m.permissionOverrides };
}

export async function permissionsFor(user: PermissionSubject, orgId?: Id | null): Promise<string[]> {
  return [...(await accessFor(user, orgId)).held.keys()];
}

/**
 * Run a change that can move people into or out of rules (team members, lead, level, linking an account, the
 * rules themselves). Anyone who gains roles must be someone the actor may give them to — never the actor
 * themselves beyond their own rights. If not, the change is undone and refused.
 */
export async function withRuleGainCheck<T>(orgId: Id, actor: GrantActor, apply: () => Promise<T>, undo: () => Promise<unknown>): Promise<T> {
  const before = await ruleRolesByUser(orgId, undefined, await AccessRule.find({ taskflowOrganizationId: orgId, active: true }).lean() as RuleDoc[]);
  const result = await apply();
  forgetAccessRules(orgId);
  try {
    const after = await ruleRolesByUser(orgId, undefined, await AccessRule.find({ taskflowOrganizationId: orgId, active: true }).lean() as RuleDoc[]);
    for (const [user, roles] of after) {
      const gained = [...roles].filter((r) => !before.get(user)?.has(r));
      if (!gained.length) continue;
      const docs = await Role.find({ _id: { $in: gained } }).select('name permissions inherits').lean();
      for (const role of docs) {
        const permissions = await roleTreePermissions([role._id]);
        if (user === actor.id) assertCanGrant(actor, permissions, { selfThroughRule: true, role: role.name });
        else assertCanAssignRole(actor, { name: role.name, permissions }, { targetUserId: user, throughRule: true });
      }
    }
  } catch (err) {
    await undo();
    forgetAccessRules(orgId);
    throw err;
  }
  return result;
}

/** The grants and revokes that count in this workspace (AUT-347): the membership's once roles are per workspace. */
export async function overridesIn(user: PermissionSubject, orgId?: Id | null): Promise<PermissionOverrides | undefined> {
  if (!orgId || !env.workspaceRoles) return user.permissionOverrides;
  const own = await membershipAccess(user._id, orgId);
  return (own?.permissionOverrides ?? user.permissionOverrides) as PermissionOverrides | undefined;
}

