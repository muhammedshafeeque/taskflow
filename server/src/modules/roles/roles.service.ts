import { Role } from './role.model';
import { env } from '../../config/env';
import { ApiError } from '../../utils/ApiError';
import { isValidPermission, PERMISSION_CODES } from '../../constants/permissions';
import { User } from '../auth/user.model';
import { assertCanGrant, type GrantActor } from '../auth/grantGuard';
import { logAudit } from '../auditLogs/logAudit';
import { AccessRule } from './accessRule.model';
import { assertValidInherits, forgetAccessRules, roleTreePermissions } from '../auth/accessProfile';
import { ProjectMember } from '../projects/projectMember.model';
import type { CreateRoleBody, UpdateRoleBody } from './roles.validation';

/** With roles per workspace (AUT-347), only this workspace's roles and the shared templates. */
function inWorkspace(ws?: string | null): Record<string, unknown> {
  if (!env.workspaceRoles || !ws) return {};
  return { $or: [{ taskflowOrganizationId: ws }, { taskflowOrganizationId: null }] };
}

export async function findAll(ws?: string | null) {
  return Role.find(inWorkspace(ws)).lean();
}

export async function findById(id: string, ws?: string | null) {
  const role = await Role.findOne({ _id: id, ...inWorkspace(ws) }).lean();
  return role ?? null;
}

/** A shared template (no workspace) is only changed by a platform administrator once roles are per workspace. */
async function assertRoleEditable(id: string, ws: string | null | undefined, actor: GrantActor) {
  if (!env.workspaceRoles || !ws) return;
  const role = await Role.findOne({ _id: id, ...inWorkspace(ws) }).select('taskflowOrganizationId').lean();
  if (!role) throw new ApiError(404, 'Role not found');
  if (!role.taskflowOrganizationId && actor.role !== 'admin') throw new ApiError(403, 'Shared roles are changed by a platform administrator; copy it into this workspace instead');
}

function validatePermissions(permissions: string[]): void {
  const invalid = permissions.filter((p) => !isValidPermission(p));
  if (invalid.length > 0) {
    throw new ApiError(400, `Invalid permission(s): ${invalid.join(', ')}. Must be from the predefined list.`);
  }
}

export async function create(input: CreateRoleBody, actor: GrantActor, ws?: string | null) {
  validatePermissions(input.permissions);
  const inherits = await assertValidInherits(null, input.inherits ?? []);
  // Everything the new role carries, its own and inherited.
  assertCanGrant(actor, [...input.permissions, ...(await roleTreePermissions(inherits))], { role: input.name });
  const role = await Role.create({ name: input.name, permissions: input.permissions, inherits, ...(env.workspaceRoles && ws ? { taskflowOrganizationId: ws } : {}) });
  logAudit({ userId: actor.id, action: 'role.create', resourceType: 'role', resourceId: String(role._id), meta: { name: role.name, permissions: role.permissions } });
  return role.toObject();
}

export async function update(id: string, input: UpdateRoleBody, actor: GrantActor, ws?: string | null) {
  await assertRoleEditable(id, ws, actor);
  const before = await Role.findById(id).lean();
  if (!before) return null;
  const had = before.permissions ?? [];
  const next = input.permissions ?? had;
  if (input.permissions !== undefined) validatePermissions(input.permissions);
  const inherits = input.inherits !== undefined ? await assertValidInherits(id, input.inherits) : (before.inherits ?? []);
  // Compare everything the role carries, own and inherited, before and after.
  const carried = new Set(await roleTreePermissions([id]));
  const carries = new Set([...next, ...(await roleTreePermissions(inherits))]);
  const added = [...carries].filter((p) => !carried.has(p));
  assertCanGrant(actor, added, { roleId: id });
  const role = await Role.findByIdAndUpdate(id, { $set: { ...input, inherits } }, { new: true, runValidators: true }).lean();
  forgetAccessRules();
  logAudit({
    userId: actor.id,
    action: 'role.update',
    resourceType: 'role',
    resourceId: id,
    meta: { name: input.name ?? before.name, added, removed: had.filter((p) => !next.includes(p)) },
  });
  return role ?? null;
}

export async function remove(id: string, actor: GrantActor, ws?: string | null) {
  await assertRoleEditable(id, ws, actor);
  const { OrganizationMember } = await import('../organizations/organizationMember.model');
  const inUseByUser = (await User.exists({ roleId: id })) || (await OrganizationMember.exists({ roleId: id }));
  const inUseByMember = await ProjectMember.exists({ role: id });
  if (inUseByUser || inUseByMember) {
    throw new ApiError(400, 'Cannot delete role that is assigned to users or project members. Reassign them first.');
  }
  if (await Role.exists({ inherits: id })) throw new ApiError(400, 'Other roles build on this role. Remove it from them first.');
  if (await AccessRule.exists({ roleIds: id })) throw new ApiError(400, 'Access rules give out this role. Remove it from them first.');
  const result = await Role.findByIdAndDelete(id);
  if (result) logAudit({ userId: actor.id, action: 'role.delete', resourceType: 'role', resourceId: id, meta: { name: result.name } });
  return result != null;
}

export function getAllPermissionCodes() {
  return PERMISSION_CODES;
}
