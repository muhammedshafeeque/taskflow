import mongoose from 'mongoose';
import { roleTreePermissions, ruleRolesByUser } from './accessProfile';
import { Role } from '../roles/role.model';
import { User } from './user.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { env } from '../../config/env';

/**
 * Users who hold a permission through their role or a personal grant — the
 * data-driven way to find approvers/recipients instead of naming a role.
 * Optionally limited to members of a workspace.
 */
export async function usersWithPermission(permission: string, workspaceId?: string | null): Promise<string[]> {
  const prefixes = permission.split('.').map((_, i, parts) => `${parts.slice(0, i).join('.')}${i ? '.' : ''}*`).filter((p) => p !== '*');
  // Roles that carry it, themselves or through a role they build on.
  const roles = await Role.find().select('_id').lean();
  const roleIds: mongoose.Types.ObjectId[] = [];
  for (const r of roles) {
    const perms = await roleTreePermissions([r._id]);
    if (perms.some((p) => p === permission || prefixes.includes(p))) roleIds.push(r._id as mongoose.Types.ObjectId);
  }
  // People who get one of those roles from their team or level in this workspace.
  const viaRules =
    workspaceId && mongoose.Types.ObjectId.isValid(workspaceId)
      ? [...(await ruleRolesByUser(workspaceId))].filter(([, rs]) => roleIds.some((id) => rs.has(String(id)))).map(([u]) => new mongoose.Types.ObjectId(u))
      : [];
  // AUT-413: with roles per workspace, the membership's role and exceptions count here, as they do for access.
  if (workspaceId && mongoose.Types.ObjectId.isValid(workspaceId) && env.workspaceRoles) {
    return holdersByMembership(permission, workspaceId, new Set(roleIds.map(String)), new Set(viaRules.map(String)));
  }
  // An exception that has ended no longer counts (AUT-99).
  const ended = (effect: 'grant' | 'revoke') => ({ 'permissionOverrides.details': { $elemMatch: { permission, effect, expiresAt: { $ne: null, $lte: new Date() } } } });
  const users = await User.find({
    enabled: { $ne: false },
    isServiceAccount: { $ne: true },
    $and: [
      { $or: [{ 'permissionOverrides.revoked': { $ne: permission } }, ended('revoke')] },
      { $or: [{ roleId: { $in: roleIds } }, { _id: { $in: viaRules } }, { 'permissionOverrides.granted': permission, $nor: [ended('grant')] }, { role: 'admin' }] },
    ],
  })
    .select('_id')
    .lean();
  let ids = users.map((u) => String(u._id));
  if (workspaceId && mongoose.Types.ObjectId.isValid(workspaceId)) {
    const members = await OrganizationMember.find({ organization: workspaceId, user: { $in: ids }, status: 'active' }).distinct('user');
    const set = new Set(members.map(String));
    ids = ids.filter((id) => set.has(id));
  }
  return ids;
}

type Overrides = { granted?: string[]; revoked?: string[]; details?: Array<{ permission: string; effect: string; expiresAt?: Date | null }> } | undefined;

/** An exception of this kind on this permission that is still in force. */
function inForce(ov: Overrides, permission: string, effect: 'grant' | 'revoke', now: Date): boolean {
  const list = effect === 'grant' ? ov?.granted : ov?.revoked;
  if (!list?.includes(permission)) return false;
  return !(ov?.details ?? []).some((d) => d.permission === permission && d.effect === effect && d.expiresAt && new Date(d.expiresAt) <= now);
}

/** Members of a workspace who hold a permission there, reading each membership's role and exceptions (AUT-413). */
async function holdersByMembership(permission: string, workspaceId: string, roleIds: Set<string>, viaRules: Set<string>): Promise<string[]> {
  const members = await OrganizationMember.find({ organization: workspaceId, status: 'active' }).select('user roleId permissionOverrides').lean();
  const own = new Map(members.map((m) => [String(m.user), m]));
  const users = await User.find({ _id: { $in: members.map((m) => m.user) }, enabled: { $ne: false }, isServiceAccount: { $ne: true } })
    .select('_id role roleId permissionOverrides')
    .lean();
  const now = new Date();
  return users
    .filter((u) => {
      const id = String(u._id);
      const m = own.get(id);
      const ov = (m?.permissionOverrides ?? u.permissionOverrides) as Overrides;
      if (inForce(ov, permission, 'revoke', now)) return false;
      const roleId = m?.roleId ?? u.roleId;
      return (roleId && roleIds.has(String(roleId))) || viaRules.has(id) || inForce(ov, permission, 'grant', now) || u.role === 'admin';
    })
    .map((u) => String(u._id));
}
