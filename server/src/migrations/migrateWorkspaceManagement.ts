/**
 * AUT-351: get existing workspaces ready for roles per workspace (AUT-347), before WORKSPACE_ROLES is switched on.
 *
 * Run by hand, never at start-up:
 *   npm run migrate-workspace-management -- --dry-run   (counts only, changes nothing)
 *   npm run migrate-workspace-management               (applies, then compares permissions)
 * Every step only fills what is missing, so running it again changes nothing.
 *
 * Rollback: set WORKSPACE_ROLES=false (or remove it) and restart. With the switch off the app reads the account
 * role and the account's grants again, which this migration never changes, so everyone is back to the old access.
 * The copied roles and membership roles stay in place and do no harm; they are read again when the switch is on.
 */
import mongoose from 'mongoose';
import { Organization } from '../modules/organizations/organization.model';
import { OrganizationMember } from '../modules/organizations/organizationMember.model';
import { User } from '../modules/auth/user.model';
import { Role } from '../modules/roles/role.model';
import { AccessRule } from '../modules/roles/accessRule.model';
import { AuditLog } from '../modules/auditLogs/auditLog.model';
import { Project } from '../modules/projects/project.model';
import { CoreCompanySettings } from '../modules/core/models/coreCompanySettings.model';
import { permissionsFor, forgetAccessRules } from '../modules/auth/accessProfile';

export type MigrationReport = {
  dryRun: boolean;
  membershipRoles: number;
  membershipGrants: number;
  owners: number;
  rolesMoved: number;
  rolesCopied: number;
  membershipsRepointed: number;
  accessRulesRepointed: number;
  auditEntries: number;
  workspaceNames: number;
  /** People whose permissions in a workspace differ before and after (should be empty). */
  differences: Array<{ workspaceId: string; userId: string; lost: string[]; gained: string[] }>;
};

type Oid = mongoose.Types.ObjectId;
const s = (v: unknown) => String(v);
const isEmpty = (o: unknown) => !o || Object.values(o as Record<string, unknown>).every((v) => !Array.isArray(v) || v.length === 0);

async function snapshot(): Promise<Map<string, string[]>> {
  forgetAccessRules();
  const out = new Map<string, string[]>();
  const members = await OrganizationMember.find({ status: 'active' }).select('organization user').lean();
  const users = new Map((await User.find({ _id: { $in: members.map((m) => m.user) } }).select('role roleId permissionOverrides').lean()).map((u) => [s(u._id), u]));
  for (const m of members) {
    const u = users.get(s(m.user));
    if (!u) continue;
    out.set(`${s(m.organization)}|${s(m.user)}`, (await permissionsFor(u as never, s(m.organization))).sort());
  }
  return out;
}

/** Permissions as the app would see them with the switch on or off. */
async function withSwitch<T>(on: boolean, fn: () => Promise<T>): Promise<T> {
  const was = process.env.WORKSPACE_ROLES;
  process.env.WORKSPACE_ROLES = on ? 'true' : 'false';
  try {
    return await fn();
  } finally {
    if (was === undefined) delete process.env.WORKSPACE_ROLES;
    else process.env.WORKSPACE_ROLES = was;
  }
}

export async function migrateWorkspaceManagement(opts: { dryRun?: boolean } = {}): Promise<MigrationReport> {
  const dryRun = Boolean(opts.dryRun);
  const report: MigrationReport = { dryRun, membershipRoles: 0, membershipGrants: 0, owners: 0, rolesMoved: 0, rolesCopied: 0, membershipsRepointed: 0, accessRulesRepointed: 0, auditEntries: 0, workspaceNames: 0, differences: [] };
  const before = dryRun ? null : await withSwitch(false, snapshot);

  // 1. Each active membership takes the person's account role and grants, so nothing changes on the day.
  const members = await OrganizationMember.find({ status: { $in: ['active', 'suspended'] } }).select('organization user roleId permissionOverrides').lean();
  const users = new Map((await User.find({ _id: { $in: members.map((m) => m.user) } }).select('roleId permissionOverrides').lean()).map((u) => [s(u._id), u]));
  for (const m of members) {
    const u = users.get(s(m.user));
    if (!u) continue;
    const set: Record<string, unknown> = {};
    if (!m.roleId && u.roleId) { set.roleId = u.roleId; report.membershipRoles += 1; }
    if (isEmpty(m.permissionOverrides) && !isEmpty(u.permissionOverrides)) { set.permissionOverrides = u.permissionOverrides; report.membershipGrants += 1; }
    if (!dryRun && Object.keys(set).length) await OrganizationMember.updateOne({ _id: m._id }, { $set: set });
  }

  // 2. One owner each: the creator while still a workspace admin, else the oldest workspace admin.
  for (const org of await Organization.find().select('createdBy').lean()) {
    const creatorAdmin = await OrganizationMember.exists({ organization: org._id, user: org.createdBy, status: 'active', role: 'org_admin' });
    if (creatorAdmin) continue;
    const oldest = await OrganizationMember.findOne({ organization: org._id, status: 'active', role: 'org_admin' }).sort({ createdAt: 1 }).select('user').lean();
    if (!oldest) continue;
    report.owners += 1;
    if (!dryRun) await Organization.updateOne({ _id: org._id }, { $set: { createdBy: oldest.user } });
  }

  // 3. Roles in use move into the workspace that uses them, or are copied into each when several do.
  //    Templates (isSystem) stay shared.
  const roleRefs = await OrganizationMember.find({ status: { $in: ['active', 'suspended'] }, roleId: { $ne: null } }).select('organization roleId').lean();
  const pending = dryRun ? members.flatMap((m) => (!m.roleId && users.get(s(m.user))?.roleId ? [{ organization: m.organization, roleId: users.get(s(m.user))!.roleId }] : [])) : [];
  const usedBy = new Map<string, Set<string>>();
  for (const r of [...roleRefs, ...pending]) {
    if (!r.roleId) continue;
    const set = usedBy.get(s(r.roleId)) ?? new Set<string>();
    set.add(s(r.organization));
    usedBy.set(s(r.roleId), set);
  }
  for (const rule of await AccessRule.find().select('taskflowOrganizationId roleIds').lean()) {
    for (const r of rule.roleIds ?? []) {
      const set = usedBy.get(s(r)) ?? new Set<string>();
      set.add(s(rule.taskflowOrganizationId));
      usedBy.set(s(r), set);
    }
  }
  const roles = await Role.find({ _id: { $in: [...usedBy.keys()] } }).lean();
  for (const role of roles) {
    if (role.isSystem || role.taskflowOrganizationId) continue;
    const workspaces = [...(usedBy.get(s(role._id)) ?? [])];
    if (workspaces.length === 1) {
      report.rolesMoved += 1;
      if (!dryRun) await Role.updateOne({ _id: role._id }, { $set: { taskflowOrganizationId: workspaces[0] } });
      continue;
    }
    // Several workspaces: the first keeps the role, each other one gets its own copy.
    const [keep, ...others] = workspaces.sort();
    if (!dryRun) await Role.updateOne({ _id: role._id }, { $set: { taskflowOrganizationId: keep } });
    for (const ws of others) {
      report.rolesCopied += 1;
      if (dryRun) continue;
      const existing = await Role.findOne({ name: role.name, taskflowOrganizationId: ws }).lean();
      const copy = existing ?? (await Role.create({ name: role.name, code: role.code, permissions: role.permissions, inherits: role.inherits, taskflowOrganizationId: ws as unknown as Oid }));
      const moved = await OrganizationMember.updateMany({ organization: ws, roleId: role._id }, { $set: { roleId: copy._id } });
      report.membershipsRepointed += moved.modifiedCount ?? 0;
      const rules = await AccessRule.updateMany({ taskflowOrganizationId: ws, roleIds: role._id }, { $set: { 'roleIds.$': copy._id } });
      report.accessRulesRepointed += rules.modifiedCount ?? 0;
    }
  }

  // 4. Older audit entries get their workspace from their project, or from meta.workspaceId.
  const projectWs = new Map((await Project.find().select('taskflowOrganizationId').lean()).map((p) => [s(p._id), p.taskflowOrganizationId]));
  const old = AuditLog.find({ taskflowOrganizationId: { $exists: false }, $or: [{ projectId: { $ne: null } }, { 'meta.workspaceId': { $exists: true } }] }).select('projectId meta').lean().cursor();
  for await (const e of old) {
    const ws = (e.projectId && projectWs.get(s(e.projectId))) || (e.meta as { workspaceId?: string } | undefined)?.workspaceId;
    if (!ws || !mongoose.isValidObjectId(String(ws))) continue;
    report.auditEntries += 1;
    if (!dryRun) await AuditLog.updateOne({ _id: e._id }, { $set: { taskflowOrganizationId: new mongoose.Types.ObjectId(String(ws)) } });
  }

  // 5. One workspace name: the company profile is what people edited, so the workspace takes its name and logo.
  for (const c of await CoreCompanySettings.find().select('taskflowOrganizationId companyName logoUrl').lean()) {
    const org = await Organization.findById(c.taskflowOrganizationId).select('name logoUrl').lean();
    if (!org) continue;
    const set: Record<string, unknown> = {};
    if (c.companyName && c.companyName !== org.name) set.name = c.companyName;
    if ((c.logoUrl || undefined) !== (org.logoUrl || undefined) && c.logoUrl) set.logoUrl = c.logoUrl;
    if (!Object.keys(set).length) continue;
    report.workspaceNames += 1;
    if (!dryRun) await Organization.updateOne({ _id: org._id }, { $set: set });
  }

  // 6. The proof: everyone's permissions in every workspace, switch off before against switch on after.
  if (before) {
    const after = await withSwitch(true, snapshot);
    for (const [key, had] of before) {
      const now = after.get(key) ?? [];
      const lost = had.filter((p) => !now.includes(p));
      const gained = now.filter((p) => !had.includes(p));
      if (lost.length || gained.length) {
        const [workspaceId, userId] = key.split('|');
        report.differences.push({ workspaceId, userId, lost, gained });
      }
    }
  }
  return report;
}
