import mongoose from 'mongoose';
import { DEFAULT_PROJECT_MEMBER_PERMISSION_CODES, FULL_PROJECT_ROLE_PERMISSION_CODES } from '../constants/permissions';
import { ensureSystemDesignations } from '../modules/projects/projectDesignation.service';

const MARKER = 'project-roles-to-designations-v1';

const sameSet = (a: unknown, b: readonly string[]) => {
  const x = [...new Set(Array.isArray(a) ? (a as string[]) : [])].sort();
  const y = [...new Set(b)].sort();
  return x.length === y.length && x.every((p, i) => p === y[i]);
};

/**
 * One-time (AUT-53): project invitations used to create and keep overwriting two global roles found by name,
 * "Project Member" and "Project Lead". Membership is now decided by each project's own designations.
 *
 * - The old auto roles are recognised by name *and* by holding exactly the permissions the old code forced
 *   on them, so an unrelated admin role is never treated as one.
 * - Members and pending invitations that point at those roles get the project's matching designation
 *   (member or lead) and lose the role link. A member's stored permissions are kept; only a member with
 *   none gets the designation's.
 * - The roles themselves are left in place and are no longer touched by code: admins may rename, edit or
 *   delete them like any other role.
 */
export async function migrateProjectRolesToDesignationsIfNeeded(): Promise<{ members: number; invitations: number }> {
  const db = mongoose.connection.db;
  if (!db) return { members: 0, invitations: 0 };
  const done = db.collection<{ _id: string; at: Date }>('appmigrations');
  if (await done.findOne({ _id: MARKER })) return { members: 0, invitations: 0 };

  const roles = await db
    .collection('roles')
    .find({ name: { $in: ['Project Member', 'Project Lead'] } })
    .project({ name: 1, permissions: 1 })
    .toArray();
  const kindOf = new Map<string, 'member' | 'lead'>();
  for (const r of roles) {
    if (r.name === 'Project Member' && sameSet(r.permissions, DEFAULT_PROJECT_MEMBER_PERMISSION_CODES)) kindOf.set(String(r._id), 'member');
    if (r.name === 'Project Lead' && sameSet(r.permissions, FULL_PROJECT_ROLE_PERMISSION_CODES)) kindOf.set(String(r._id), 'lead');
  }

  let members = 0;
  let invitations = 0;
  if (kindOf.size) {
    const roleIds = [...kindOf.keys()].map((id) => new mongoose.Types.ObjectId(id));
    const designationsOf = new Map<string, Awaited<ReturnType<typeof ensureSystemDesignations>>>();
    const designations = async (projectId: unknown) => {
      const key = String(projectId);
      if (!designationsOf.has(key)) designationsOf.set(key, await ensureSystemDesignations(key));
      return designationsOf.get(key)!;
    };

    for await (const m of db.collection('projectmembers').find({ role: { $in: roleIds } })) {
      const kind = kindOf.get(String(m.role))!;
      const set: Record<string, unknown> = {};
      if (!m.designationId) {
        const d = (await designations(m.project))[kind];
        set.designationId = d._id;
        if (!Array.isArray(m.permissions) || !m.permissions.length) set.permissions = d.permissions;
      }
      await db.collection('projectmembers').updateOne({ _id: m._id }, { $set: { ...set, role: null } });
      members++;
    }

    for await (const inv of db.collection('projectinvitations').find({ role: { $in: roleIds }, status: 'pending' })) {
      const kind = kindOf.get(String(inv.role))!;
      const set: Record<string, unknown> = { role: null };
      if (!inv.designationId) set.designationId = (await designations(inv.project))[kind]._id;
      await db.collection('projectinvitations').updateOne({ _id: inv._id }, { $set: set });
      invitations++;
    }
  }

  await done.updateOne({ _id: MARKER }, { $set: { at: new Date(), members, invitations, roles: [...kindOf.keys()] } }, { upsert: true });
  if (members || invitations) console.log(`[migrate] project roles → designations: ${members} member(s), ${invitations} invitation(s)`);
  return { members, invitations };
}
