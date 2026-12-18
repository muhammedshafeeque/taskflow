/**
 * Service accounts that automations act as (AUT-105): a user nobody can sign in with, with a normal role and, if
 * needed, a place in chosen projects. Nobody can use one that may do more than they may themselves.
 */
import crypto from 'crypto';
import type { Request } from 'express';
import mongoose from 'mongoose';
import { hasProjectFullAccess, projectAccessFor } from '../../middleware/requireProjectPermission';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';
import type { AuthPayload } from '../../types/express';
import { ApiError } from '../../utils/ApiError';
import type { AutomationClaims } from '../../utils/automationContext';
import { logAudit } from '../auditLogs/logAudit';
import { permissionsFor, roleTreePermissions, type PermissionSubject } from '../auth/accessProfile';
import { assertCanGrant, isPlatformAdmin, permissionsNotHeld, type GrantActor } from '../auth/grantGuard';
import { User } from '../auth/user.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { Project } from '../projects/project.model';
import { ProjectDesignation } from '../projects/projectDesignation.model';
import { ProjectMember } from '../projects/projectMember.model';
import { Role } from '../roles/role.model';
import { Automation } from './automations.models';

const KIND = 'automation';
const isId = (v: unknown) => mongoose.isValidObjectId(String(v ?? ''));

/** The account, if it can be used in this workspace now, with what it may do. */
export async function identityOf(orgId: string, id: unknown) {
  if (!id || !isId(id)) return null;
  const user = await User.findOne({ _id: String(id), isServiceAccount: true, serviceKind: KIND, enabled: { $ne: false } }).lean();
  if (!user || !(await OrganizationMember.exists({ organization: orgId, user: user._id, status: 'active' }))) return null;
  return { id: String(user._id), name: user.name, email: user.email, roleId: user.roleId ? String(user.roleId) : undefined, permissions: await permissionsFor(user as PermissionSubject, orgId) };
}
export type Identity = NonNullable<Awaited<ReturnType<typeof identityOf>>>;

/** Signs a request in as the service account its token names. Only the server makes these tokens. */
export async function authenticateAutomation(req: Request, claims: AutomationClaims): Promise<ApiError | null> {
  const who = await identityOf(claims.activeOrganizationId, claims.sub);
  if (!who) return new ApiError(401, 'This service account is not active in the workspace');
  req.user = { id: who.id, email: who.email, name: who.name, role: 'user', roleId: who.roleId, permissions: who.permissions, mustChangePassword: false, userType: 'taskflow' } as AuthPayload;
  req.activeOrganizationId = claims.activeOrganizationId;
  return null;
}

/** What the account lacks: workspace permissions, and permissions in one project. */
export async function missingFor(who: Identity, needs: string[], project?: { id: string; needs: string[] }): Promise<string[]> {
  const missing = needs.filter((p) => !userHasPermission(who.permissions, p));
  if (project?.needs.length && isId(project.id)) {
    const access = await projectAccessFor(project.id, who.id, who.permissions);
    if (!access.full) missing.push(...project.needs.filter((p) => !userHasPermission([...access.held.keys()], p)));
  }
  return missing;
}

/** Whoever sets up an automation must be allowed to do everything its account can do. */
export async function assertCanUseIdentity(orgId: string, actor: GrantActor, id: unknown): Promise<Identity> {
  const who = await identityOf(orgId, id);
  if (!who) throw new ApiError(400, 'Choose an active service account for the automation to run as');
  if (isPlatformAdmin(actor)) return who;
  assertCanGrant(actor, who.permissions, { serviceAccount: who.id });
  for (const m of await ProjectMember.find({ user: who.id }).select('project permissions').lean()) await assertHoldsInProject(actor, String(m.project), m.permissions);
  return who;
}

async function assertHoldsInProject(actor: GrantActor, projectId: string, wanted: string[]) {
  if (isPlatformAdmin(actor) || hasProjectFullAccess(actor.permissions)) return;
  const { held } = await projectAccessFor(projectId, actor.id, actor.permissions);
  if (permissionsNotHeld([...held.keys()], wanted).length) throw new ApiError(403, 'You cannot give a service account more rights in a project than you have there yourself');
}

export async function listIdentities(orgId: string) {
  const members = await OrganizationMember.find({ organization: orgId, status: 'active' }).distinct('user');
  const users = await User.find({ _id: { $in: members }, isServiceAccount: true, serviceKind: KIND }).select('name roleId enabled').populate<{ roleId: { _id: unknown; name: string } | null }>('roleId', 'name').sort({ name: 1 }).lean();
  const ids = users.map((u) => u._id);
  const [places, used] = await Promise.all([
    ProjectMember.find({ user: { $in: ids } }).select('user project designationId').populate<{ project: { _id: unknown; name: string } | null }>('project', 'name').lean(),
    Automation.aggregate<{ _id: unknown; n: number }>([{ $match: { taskflowOrganizationId: new mongoose.Types.ObjectId(orgId), identityId: { $in: ids } } }, { $group: { _id: '$identityId', n: { $sum: 1 } } }]),
  ]);
  return users.map((u) => ({
    _id: String(u._id),
    name: u.name,
    role: u.roleId ? { _id: String(u.roleId._id), name: u.roleId.name } : null,
    enabled: u.enabled !== false,
    usedBy: used.find((x) => String(x._id) === String(u._id))?.n ?? 0,
    projects: places.filter((p) => String(p.user) === String(u._id) && p.project).map((p) => ({ projectId: String(p.project!._id), name: p.project!.name, designationId: p.designationId ? String(p.designationId) : null })),
  }));
}

type IdentityInput = { name?: unknown; roleId?: unknown; enabled?: unknown; projects?: unknown };

export async function saveIdentity(orgId: string, actor: GrantActor, input: IdentityInput, id?: string) {
  const name = String(input.name ?? '').trim().slice(0, 80);
  if (!name) throw new ApiError(400, 'Give the service account a name');
  const role = isId(input.roleId) ? await Role.findById(String(input.roleId)).select('name permissions').lean() : null;
  if (!role) throw new ApiError(400, 'Choose a role: it decides what the service account may do');

  const places: Array<{ project: string; designationId: unknown; permissions: string[] }> = [];
  for (const p of (Array.isArray(input.projects) ? input.projects : []).slice(0, 100) as Array<{ projectId?: unknown; designationId?: unknown }>) {
    const designation = isId(p?.projectId) && isId(p?.designationId) ? await ProjectDesignation.findOne({ _id: String(p.designationId), projectId: String(p.projectId) }).lean() : null;
    if (!designation || !(await Project.exists({ _id: designation.projectId, taskflowOrganizationId: orgId }))) throw new ApiError(400, 'Choose a project and one of its designations');
    if (places.some((x) => x.project === String(designation.projectId))) throw new ApiError(400, 'Each project can be listed once');
    places.push({ project: String(designation.projectId), designationId: designation._id, permissions: designation.permissions });
  }

  // Changing an account changes every automation that uses it, so its present rights count too.
  if (id) {
    const current = await User.findOne({ _id: isId(id) ? id : null, isServiceAccount: true, serviceKind: KIND }).lean();
    if (!current || !(await OrganizationMember.exists({ organization: orgId, user: current._id }))) throw new ApiError(404, 'Service account not found');
    if (current.enabled !== false) await assertCanUseIdentity(orgId, actor, id);
  }
  // What the role gives once the roles it builds on are counted, not only what it lists.
  assertCanGrant(actor, await roleTreePermissions([role._id]), { role: role.name });
  for (const p of places) await assertHoldsInProject(actor, p.project, p.permissions);

  const fields = { name, roleId: role._id, enabled: input.enabled !== false };
  const user = id
    ? await User.findByIdAndUpdate(id, { $set: fields }, { new: true })
    : await User.create({ ...fields, email: `automation+${crypto.randomUUID()}@service.atrium.invalid`, role: 'user', mustChangePassword: false, password: null, isServiceAccount: true, serviceKind: KIND });
  await OrganizationMember.updateOne({ organization: orgId, user: user!._id }, { $setOnInsert: { organization: orgId, user: user!._id, role: 'org_member', status: 'active' } }, { upsert: true });
  await ProjectMember.deleteMany({ user: user!._id, project: { $nin: places.map((p) => p.project) } });
  for (const p of places) await ProjectMember.updateOne({ project: p.project, user: user!._id }, { $set: { designationId: p.designationId, permissions: p.permissions } }, { upsert: true });
  logAudit({ userId: actor.id, action: id ? 'automation.identity.update' : 'automation.identity.create', resourceType: 'service_account', resourceId: String(user!._id), meta: { name, role: role.name, projects: places.length } });
  return (await listIdentities(orgId)).find((x) => x._id === String(user!._id));
}

export async function deleteIdentity(orgId: string, actorId: string, id: string) {
  const row = (await listIdentities(orgId)).find((x) => x._id === id);
  if (!row) throw new ApiError(404, 'Service account not found');
  if (row.usedBy) throw new ApiError(409, `${row.usedBy} automation(s) run as this account. Choose another one for them first.`);
  // Its name stays on what it did, so the account is only switched off and taken out of the workspace.
  await User.updateOne({ _id: id }, { $set: { enabled: false } });
  await OrganizationMember.deleteOne({ organization: orgId, user: id });
  await ProjectMember.deleteMany({ user: id });
  logAudit({ userId: actorId, action: 'automation.identity.delete', resourceType: 'service_account', resourceId: id, meta: { name: row.name } });
}
