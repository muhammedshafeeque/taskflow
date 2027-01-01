import { notifyUsers } from '../notifications/domainNotify';
import { endBookings } from '../resources/projectBookings';
import { ProjectInvitation } from '../projects/projectInvitation.model';
import { ProjectMember } from '../projects/projectMember.model';
import { Project } from '../projects/project.model';
import mongoose from 'mongoose';
import { Organization } from './organization.model';
import { OrganizationMember } from './organizationMember.model';
import { User } from '../auth/user.model';
import { ApiError } from '../../utils/ApiError';
import type { CreateOrganizationInput, UpdateOrganizationInput } from './organizations.validation';
import { PRODUCT_NAME } from '../../config/brand';
import { logAudit } from '../auditLogs/logAudit';
import { ARCHIVED_MESSAGE, forgetWorkspaceStatus, isWorkspaceAdmin } from './workspaceStatus';
import { Bookmark } from '../bookmarks/bookmark.model';

export type OrganizationSummary = {
  id: string;
  name: string;
  slug: string;
  role: string;
  status?: string;
  logoUrl?: string;
};

function slugify(name: string): string {
  const s = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 60);
  return s || 'workspace';
}

export async function listOrganizationsForUser(userId: string): Promise<OrganizationSummary[]> {
  const uid = mongoose.Types.ObjectId.isValid(userId) ? new mongoose.Types.ObjectId(userId) : userId;
  const rows = await OrganizationMember.find({ user: uid, status: 'active' })
    .populate('organization', 'name slug status logoUrl')
    .sort({ createdAt: 1 })
    .lean();
  const out: OrganizationSummary[] = [];
  for (const m of rows) {
    const o = m.organization as {
      _id?: unknown;
      name?: string;
      slug?: string;
      status?: string;
      logoUrl?: string;
    } | null;
    if (!o?._id) continue;
    // Archived workspaces stay in the list only for their admins, who may restore them (AUT-340).
    if (o.status === 'archived' && m.role !== 'org_admin') continue;
    out.push({
      id: String(o._id),
      name: String(o.name ?? ''),
      slug: String(o.slug ?? ''),
      role: m.role,
      status: o.status,
      logoUrl: o.logoUrl || undefined,
    });
  }
  // Open workspaces first, so nobody lands in an archived one by default.
  return out.sort((a, b) => Number(a.status === 'archived') - Number(b.status === 'archived'));
}

/**
 * Create a workspace (AUT-344): only when this install lets the person create one, with its company settings
 * seeded, and the creator as its admin. If anything fails, nothing is left behind.
 */
export async function createOrganization(userId: string, input: CreateOrganizationInput, fromWorkspaceId?: string | null): Promise<unknown> {
  const uid = mongoose.Types.ObjectId.isValid(userId) ? new mongoose.Types.ObjectId(userId) : userId;
  const creator = await User.findById(uid).select('role').lean();
  if (!creator) throw new ApiError(401, 'User not found');
  const { canCreateWorkspace } = await import('../platformSettings/platformSettings.service');
  if (!(await canCreateWorkspace(creator))) throw new ApiError(403, 'Only a platform administrator can create workspaces');

  const timezone = input.timezone;
  if (timezone) {
    try {
      new Intl.DateTimeFormat('en', { timeZone: timezone });
    } catch {
      throw new ApiError(400, 'That time zone is not known');
    }
  }
  const { CoreCompanySettings } = await import('../core/models/coreCompanySettings.model');
  const { FALLBACK_CURRENCY } = await import('../core/baseCurrency');
  // Missing choices start from the workspace they are in now, which is usually the same company.
  const from = fromWorkspaceId && mongoose.Types.ObjectId.isValid(fromWorkspaceId)
    ? await CoreCompanySettings.findOne({ taskflowOrganizationId: fromWorkspaceId }).select('baseCurrencyCode country countryCode timezone').lean()
    : null;

  let slug = slugify(input.name);
  let attempt = 0;
  while (await Organization.exists({ $or: [{ slug }, { previousSlugs: slug }] })) {
    attempt += 1;
    slug = `${slugify(input.name)}-${attempt}`;
  }
  const org = await Organization.create({
    name: input.name.trim(),
    slug,
    description: (input.description ?? '').trim(),
    createdBy: uid,
    status: 'active',
  });
  try {
    await OrganizationMember.create({ organization: org._id, user: uid, role: 'org_admin', status: 'active' });
    await CoreCompanySettings.create({
      taskflowOrganizationId: org._id,
      companyName: org.name,
      baseCurrencyCode: input.baseCurrencyCode ?? from?.baseCurrencyCode ?? FALLBACK_CURRENCY,
      ...((input.country ?? from?.country) ? { country: input.country ?? from?.country } : {}),
      ...((input.countryCode ?? from?.countryCode) ? { countryCode: input.countryCode ?? from?.countryCode } : {}),
      ...((timezone ?? from?.timezone) ? { timezone: timezone ?? from?.timezone } : {}),
    });
  } catch (err) {
    // No half-made workspace: undo what was written.
    await Promise.allSettled([
      OrganizationMember.deleteMany({ organization: org._id }),
      CoreCompanySettings.deleteMany({ taskflowOrganizationId: org._id }),
      Organization.deleteOne({ _id: org._id }),
    ]);
    throw err;
  }
  logAudit({ userId: String(uid), action: 'organization.created', resourceType: 'organization', resourceId: String(org._id), meta: { workspaceId: String(org._id), name: org.name, slug } });
  return org.toObject();
}

export async function assertActiveMember(userId: string, organizationId: string): Promise<void> {
  const ok = await OrganizationMember.findOne({
    organization: organizationId,
    user: userId,
    status: 'active',
  }).select('role').lean();
  if (!ok) throw new ApiError(403, 'Not a member of this workspace');
  // Members can't enter an archived workspace; its admins still can, read-only (AUT-340).
  if ((await Organization.exists({ _id: organizationId, status: 'archived' })) && !(await isWorkspaceAdmin(userId, organizationId))) {
    throw new ApiError(403, ARCHIVED_MESSAGE);
  }
}

export async function assertOrgAdmin(userId: string, organizationId: string): Promise<void> {
  // One idea of "runs this workspace" (AUT-347): see isWorkspaceAdmin.
  if (!(await isWorkspaceAdmin(userId, organizationId))) throw new ApiError(403, 'Workspace admin access required');
}

export async function getOrganizationDetail(userId: string, organizationId: string): Promise<{
  organization: unknown;
  members: unknown[];
}> {
  await assertActiveMember(userId, organizationId);
  const organization = await Organization.findById(organizationId).lean();
  if (!organization) throw new ApiError(404, 'Workspace not found');
  const members = await OrganizationMember.find({ organization: organizationId })
    .populate('user', 'name email')
    .sort({ role: 1, createdAt: 1 })
    .lean();
  return { organization, members };
}

export async function listTfOrgMembers(userId: string, organizationId: string): Promise<unknown[]> {
  await assertActiveMember(userId, organizationId);
  const org = await Organization.findById(organizationId).select('createdBy pendingOwnerId').lean();
  const isAdmin = await isWorkspaceAdmin(userId, organizationId);
  // Admins also see invited and suspended people (AUT-346).
  const rows = await OrganizationMember.find({ organization: organizationId, status: isAdmin ? { $in: ['active', 'invited', 'suspended'] } : 'active' })
    // Whether the account itself is disabled, shown on the members page (AUT-378).
    .populate('user', 'name email enabled')
    .sort({ role: 1, createdAt: 1 })
    .lean();
  return rows.map((m) => {
    const uid = String((m.user as { _id?: unknown } | null)?._id ?? m.user);
    return { ...m, joinedAt: (m as { createdAt?: Date }).createdAt, isOwner: uid === String(org?.createdBy), ownershipOffered: uid === String(org?.pendingOwnerId ?? '') };
  });
}

async function assertNotOwner(organizationId: string, targetUserId: string, what: string) {
  const org = await Organization.findById(organizationId).select('createdBy').lean();
  if (org && String(org.createdBy) === String(targetUserId)) throw new ApiError(400, `The owner can't be ${what}. Transfer ownership first.`);
}

async function adminsLeft(organizationId: string, without: string): Promise<number> {
  return OrganizationMember.countDocuments({ organization: organizationId, status: 'active', role: 'org_admin', user: { $ne: without } });
}

function tellMember(userId: string, title: string, body: string, actorUserId: string) {
  void notifyUsers([userId], 'workspace_member_role_changed', { title, body }, actorUserId);
}

/** Suspend or reactivate a member (AUT-346). A suspended member can't open the workspace until reactivated. */
export async function setMemberSuspended(actorUserId: string, organizationId: string, targetUserId: string, suspended: boolean): Promise<void> {
  await assertOrgAdmin(actorUserId, organizationId);
  if (String(actorUserId) === String(targetUserId)) throw new ApiError(400, "You can't suspend yourself");
  const target = await OrganizationMember.findOne({ organization: organizationId, user: targetUserId, status: suspended ? 'active' : 'suspended' });
  if (!target) throw new ApiError(404, 'Member not found');
  if (!suspended) {
    const { assertWorkspaceSeat } = await import('../users/userSeats');
    await assertWorkspaceSeat(organizationId);
  }
  if (suspended) {
    await assertNotOwner(organizationId, targetUserId, 'suspended');
    if (target.role === 'org_admin' && (await adminsLeft(organizationId, targetUserId)) < 1) throw new ApiError(400, 'Cannot suspend the last workspace admin');
  }
  target.set('status', suspended ? 'suspended' : 'active');
  await target.save();
  if (suspended) await endWorkspaceAccess(organizationId, targetUserId);
  const org = await Organization.findById(organizationId).select('name').lean();
  logAudit({ userId: actorUserId, action: suspended ? 'organization.member_suspended' : 'organization.member_reactivated', resourceType: 'organization', resourceId: organizationId, meta: { workspaceId: organizationId, member: String(targetUserId) } });
  tellMember(String(targetUserId), suspended ? `Your access to ${org?.name ?? 'a workspace'} is paused` : `You can use ${org?.name ?? 'a workspace'} again`, suspended ? 'A workspace admin suspended your membership.' : 'A workspace admin reactivated your membership.', actorUserId);
}

/** API tokens made for this workspace stop working; requests check membership, so sign-ins end at once. */
async function endWorkspaceAccess(organizationId: string, userId: string): Promise<void> {
  const { ApiToken } = await import('../apiTokens/apiToken.model');
  await ApiToken.updateMany({ userId, organizationId, revokedAt: { $exists: false } }, { $set: { revokedAt: new Date() } });
  await User.updateOne({ _id: userId, lastOrganizationId: organizationId }, { $set: { lastOrganizationId: null } });
}

/** Offer ownership to another active member; they accept to take it (AUT-346). */
export async function offerOwnership(actorUserId: string, organizationId: string, targetUserId: string): Promise<void> {
  const org = await Organization.findById(organizationId);
  if (!org) throw new ApiError(404, 'Workspace not found');
  if (String(org.createdBy) !== String(actorUserId)) throw new ApiError(403, 'Only the owner can hand over ownership');
  if (String(targetUserId) === String(actorUserId)) throw new ApiError(400, 'You already own this workspace');
  const target = await OrganizationMember.exists({ organization: organizationId, user: targetUserId, status: 'active' });
  if (!target) throw new ApiError(400, 'Ownership can only go to an active member');
  org.set('pendingOwnerId', new mongoose.Types.ObjectId(targetUserId));
  await org.save();
  logAudit({ userId: actorUserId, action: 'organization.ownership_offered', resourceType: 'organization', resourceId: organizationId, meta: { workspaceId: organizationId, to: String(targetUserId) } });
  tellMember(String(targetUserId), `You've been offered ownership of ${org.name}`, 'Open the workspace members page to accept or decline.', actorUserId);
}

export async function answerOwnership(userId: string, organizationId: string, accept: boolean): Promise<void> {
  const org = await Organization.findById(organizationId);
  if (!org || String(org.pendingOwnerId ?? '') !== String(userId)) throw new ApiError(404, 'No ownership offer for you here');
  const previous = String(org.createdBy);
  if (accept) {
    const still = await OrganizationMember.findOne({ organization: organizationId, user: userId, status: 'active' });
    if (!still) throw new ApiError(400, 'Only an active member can take ownership');
    still.set('role', 'org_admin');
    await still.save();
    org.set('createdBy', new mongoose.Types.ObjectId(userId));
  }
  org.set('pendingOwnerId', undefined);
  await org.save();
  logAudit({ userId, action: accept ? 'organization.ownership_transferred' : 'organization.ownership_declined', resourceType: 'organization', resourceId: organizationId, meta: { workspaceId: organizationId, from: previous, to: String(userId) } });
  tellMember(previous, accept ? `You handed ${org.name} over` : `Ownership of ${org.name} was declined`, accept ? 'The new owner accepted. You stay a workspace admin.' : 'You are still the owner.', userId);
}

export async function addMemberByEmail(
  actorUserId: string,
  organizationId: string,
  email: string,
  role: 'org_admin' | 'org_member' = 'org_member'
): Promise<unknown> {
  await assertOrgAdmin(actorUserId, organizationId);
  const norm = email.toLowerCase().trim();
  const target = await User.findOne({ email: norm }).lean();
  if (!target) {
    throw new ApiError(404, `No ${PRODUCT_NAME} user exists with that email. They must sign in once before being added.`);
  }
  if (String(target._id) === actorUserId) {
    throw new ApiError(400, 'You are already a member');
  }
  try {
    const row = await OrganizationMember.create({
      organization: organizationId,
      user: target._id,
      role,
      status: 'active',
    });
    await row.populate('user', 'name email');
    return row.toObject();
  } catch (e: unknown) {
    const code = (e as { code?: number }).code;
    if (code === 11000) {
      throw new ApiError(409, 'User is already a member of this workspace');
    }
    throw e;
  }
}

export async function updateMemberRole(
  actorUserId: string,
  organizationId: string,
  targetUserId: string,
  role: 'org_admin' | 'org_member'
): Promise<unknown> {
  await assertOrgAdmin(actorUserId, organizationId);
  const target = await OrganizationMember.findOne({
    organization: organizationId,
    user: targetUserId,
    status: 'active',
  }).lean();
  if (!target) throw new ApiError(404, 'Member not found');
  if (role === 'org_member') await assertNotOwner(organizationId, targetUserId, 'made a member');
  if (role === 'org_member' && target.role === 'org_admin') {
    const adminCount = await OrganizationMember.countDocuments({
      organization: organizationId,
      status: 'active',
      role: 'org_admin',
    });
    if (adminCount <= 1) {
      throw new ApiError(400, 'Cannot remove the last workspace admin');
    }
  }
  const updated = await OrganizationMember.findOneAndUpdate(
    { organization: organizationId, user: targetUserId },
    { $set: { role } },
    { new: true }
  )
    .populate('user', 'name email')
    .lean();
  if (target.role !== role) {
    logAudit({ userId: actorUserId, action: 'organization.member_role_changed', resourceType: 'organization', resourceId: organizationId, meta: { workspaceId: organizationId, member: String(targetUserId), before: target.role, after: role } });
    void notifyUsers([targetUserId], 'workspace_member_role_changed', { title: 'Your workspace role changed', body: role === 'org_admin' ? 'You are now a workspace admin' : 'You are now a workspace member' }, actorUserId);
  }
  return updated;
}

export async function updateOrganization(
  actorUserId: string,
  organizationId: string,
  input: UpdateOrganizationInput
): Promise<unknown> {
  // The seat limit is a platform admin's to set, for any workspace (AUT-349).
  const actor = await User.findById(actorUserId).select('role').lean();
  if (input.seatLimit !== undefined && actor?.role !== 'admin') throw new ApiError(403, 'Only a platform administrator can set the seat limit');
  if (!(input.seatLimit !== undefined && Object.keys(input).length === 1 && actor?.role === 'admin')) await assertOrgAdmin(actorUserId, organizationId);
  const org = await Organization.findById(organizationId);
  if (!org) throw new ApiError(404, 'Workspace not found');
  if (input.seatLimit !== undefined) {
    const was = org.seatLimit ?? null;
    org.set('seatLimit', input.seatLimit);
    if (was !== (input.seatLimit ?? null)) logAudit({ userId: actorUserId, action: 'organization.seat_limit_changed', resourceType: 'organization', resourceId: organizationId, meta: { workspaceId: organizationId, before: was, after: input.seatLimit ?? null } });
  }
  const before = { name: org.name, description: org.description ?? '', slug: org.slug, logoUrl: org.logoUrl ?? '', status: org.status };
  if (input.name !== undefined) org.set('name', input.name.trim());
  if (input.description !== undefined) org.set('description', input.description.trim());
  if (input.logoUrl !== undefined) {
    const url = (input.logoUrl ?? '').trim();
    if (url && !url.startsWith('/') && !/^https?:\/\//i.test(url)) throw new ApiError(400, 'The logo must be a path or an http(s) address');
    org.set('logoUrl', url || undefined);
  }
  // A new slug keeps the old one working as a redirect (AUT-343).
  if (input.slug !== undefined && input.slug !== org.slug) {
    const taken = await Organization.exists({ _id: { $ne: org._id }, $or: [{ slug: input.slug }, { previousSlugs: input.slug }] });
    if (taken) throw new ApiError(409, 'That web address is taken');
    org.set('previousSlugs', [...new Set([...(org.previousSlugs ?? []), org.slug])].filter((s) => s !== input.slug));
    org.set('slug', input.slug);
  }
  if (input.status !== undefined) org.set('status', input.status);
  // Restoring a workspace that was set to be deleted is reserved for its owner's cancel (AUT-345).
  if (input.status === 'active' && org.deletionScheduledFor) throw new ApiError(409, 'This workspace is set to be deleted: its owner can cancel that');
  await org.save();
  const after = { name: org.name, description: org.description ?? '', slug: org.slug, logoUrl: org.logoUrl ?? '', status: org.status };
  const changed = (Object.keys(before) as Array<keyof typeof before>).filter((k) => before[k] !== after[k]);

  // Organization is the one source for name and logo; company settings keep a copy for older readers.
  if (changed.includes('name') || changed.includes('logoUrl')) {
    const { CoreCompanySettings } = await import('../core/models/coreCompanySettings.model');
    await CoreCompanySettings.updateOne(
      { taskflowOrganizationId: org._id },
      after.logoUrl ? { $set: { companyName: after.name, logoUrl: after.logoUrl } } : { $set: { companyName: after.name }, $unset: { logoUrl: 1 } }
    );
  }
  const details = changed.filter((k) => k !== 'status');
  if (details.length) {
    logAudit({ userId: actorUserId, action: 'organization.updated', resourceType: 'organization', resourceId: organizationId, meta: { workspaceId: organizationId, before: Object.fromEntries(details.map((k) => [k, before[k]])), after: Object.fromEntries(details.map((k) => [k, after[k]])) } });
  }
  if (input.status !== undefined && input.status !== before.status) {
    forgetWorkspaceStatus(organizationId);
    const archived = input.status === 'archived';
    logAudit({ userId: actorUserId, action: archived ? 'organization.archived' : 'organization.restored', resourceType: 'organization', resourceId: organizationId, meta: { workspaceId: organizationId, name: org.name } });
    const members = await OrganizationMember.find({ organization: organizationId, status: 'active' }).select('user').lean();
    const ids = members.map((m) => String(m.user)).filter((id) => id !== actorUserId);
    if (ids.length) {
      void notifyUsers(ids, archived ? 'workspace_archived' : 'workspace_restored', {
        title: archived ? `${org.name} was archived` : `${org.name} is open again`,
        body: archived ? 'You can no longer open this workspace. Its admins can restore it.' : 'You can use this workspace again.',
      }, actorUserId);
    }
  }
  return org.toObject();
}

/** A workspace by its web address, also by one it used before (AUT-343). */
export async function findOrganizationBySlug(slug: unknown) {
  const s = String(slug ?? '').trim().toLowerCase();
  if (!s) return null;
  return (await Organization.findOne({ slug: s }).select('_id name slug').lean()) ?? (await Organization.findOne({ previousSlugs: s }).select('_id name slug').lean());
}

/** Remove another member (org admin) or leave workspace (self). Last org admin cannot be removed. */
/** What removing a member also changed in the workspace (AUT-374). */
export type MemberRemoval = {
  removed: true;
  projectMemberships: number;
  projectInvitations: number;
  newLeadFor: Array<{ id: string; key: string; name: string }>;
  bookingsEnded: number;
};

/**
 * Projects the member leads must get a new lead first: without one the call is refused with the list, so the
 * admin can pick someone (newLeadId) and send it again.
 */
async function leadHandover(organizationId: string, targetUserId: string, newLeadId: string | undefined) {
  const led = await Project.find({ taskflowOrganizationId: organizationId, lead: targetUserId }).select('_id key name').lean();
  if (!led.length) return [];
  const list = led.map((p) => ({ id: String(p._id), key: p.key, name: p.name }));
  if (!newLeadId) {
    throw new ApiError(409, `They lead ${list.length === 1 ? 'a project' : `${list.length} projects`} (${list.map((p) => p.key).join(', ')}). Choose a new lead for ${list.length === 1 ? 'it' : 'them'}.`, {
      reason: 'leads_projects',
      projects: list,
    });
  }
  if (String(newLeadId) === String(targetUserId)) throw new ApiError(400, 'Choose someone else as the new lead');
  if (!mongoose.isValidObjectId(newLeadId) || !(await OrganizationMember.exists({ organization: organizationId, user: newLeadId, status: 'active' }))) {
    throw new ApiError(400, 'The new lead must be an active member of this workspace');
  }
  return list;
}

export async function removeOrganizationMember(
  actorUserId: string,
  organizationId: string,
  targetUserId: string,
  opts: { newLeadId?: string } = {}
): Promise<MemberRemoval> {
  const isSelf = actorUserId === targetUserId;
  const target = await OrganizationMember.findOne({
    organization: organizationId,
    user: targetUserId,
    status: { $in: ['active', 'suspended', 'invited'] },
  }).lean();
  if (!target) throw new ApiError(404, 'Member not found');

  if (isSelf) {
    await assertActiveMember(actorUserId, organizationId);
  } else {
    await assertOrgAdmin(actorUserId, organizationId);
  }

  await assertNotOwner(organizationId, targetUserId, isSelf ? 'the one to leave' : 'removed');
  if (target.role === 'org_admin') {
    const adminCount = await OrganizationMember.countDocuments({
      organization: organizationId,
      status: 'active',
      role: 'org_admin',
    });
    if (adminCount <= 1) {
      throw new ApiError(400, 'Cannot remove the last workspace admin');
    }
  }

  const newLeadFor = await leadHandover(organizationId, targetUserId, opts.newLeadId);

  await OrganizationMember.deleteOne({ organization: organizationId, user: targetUserId });
  await endWorkspaceAccess(organizationId, targetUserId);

  // Their place in the workspace's projects goes with them (AUT-374); issues, comments and work logs keep their name.
  const orgOid = new mongoose.Types.ObjectId(organizationId);
  if (newLeadFor.length) {
    const ids = newLeadFor.map((p) => new mongoose.Types.ObjectId(p.id));
    await Project.updateMany({ _id: { $in: ids } }, { $set: { lead: new mongoose.Types.ObjectId(opts.newLeadId!) } });
    // The new lead is a member of each project they now lead.
    for (const id of ids) await ProjectMember.updateOne({ project: id, user: opts.newLeadId }, { $setOnInsert: { project: id, user: opts.newLeadId } }, { upsert: true });
  }
  const projectIds = await Project.find({ taskflowOrganizationId: orgOid }).distinct('_id');
  const projectMemberships = (await ProjectMember.deleteMany({ user: targetUserId, project: { $in: projectIds } })).deletedCount;
  const projectInvitations = (await ProjectInvitation.deleteMany({ user: targetUserId, project: { $in: projectIds }, status: 'pending' })).deletedCount;
  const bookingsEnded = await endBookings(orgOid, { userId: new mongoose.Types.ObjectId(targetUserId) });
  // Their Quick Access pins here go too; pins in other workspaces stay (AUT-385).
  const pinsRemoved = (await Bookmark.deleteMany({ user: new mongoose.Types.ObjectId(targetUserId), taskflowOrganizationId: orgOid })).deletedCount;
  const org = await Organization.findById(organizationId).select('name pendingOwnerId').lean();
  if (org && String(org.pendingOwnerId ?? '') === String(targetUserId)) await Organization.updateOne({ _id: organizationId }, { $unset: { pendingOwnerId: 1 } });
  logAudit({
    userId: actorUserId,
    action: isSelf ? 'organization.member_left' : 'organization.member_removed',
    resourceType: 'organization',
    resourceId: organizationId,
    meta: { workspaceId: organizationId, member: String(targetUserId), projectMemberships, projectInvitations, bookingsEnded, pinsRemoved, newLead: opts.newLeadId ?? null, newLeadFor: newLeadFor.map((p) => p.key) },
  });
  if (!isSelf) tellMember(String(targetUserId), `You were removed from ${org?.name ?? 'a workspace'}`, 'A workspace admin removed your membership.', actorUserId);
  for (const p of newLeadFor) void notifyUsers([opts.newLeadId!], 'project_role_changed', { title: `You now lead ${p.name}`, link: `/projects/${p.id}` }).catch(() => undefined);
  return { removed: true, projectMemberships, projectInvitations, newLeadFor, bookingsEnded };
}

/** Workspaces that have invited this person and that they haven't answered yet (AUT-342). */
export async function listMyWorkspaceInvitations(userId: string): Promise<Array<{ id: string; name: string; logoUrl?: string; invitedAt?: Date }>> {
  if (!mongoose.Types.ObjectId.isValid(userId)) return [];
  const rows = await OrganizationMember.find({ user: userId, status: 'invited' }).populate('organization', 'name status logoUrl').sort({ createdAt: 1 }).lean();
  return rows.flatMap((m) => {
    const o = m.organization as { _id?: unknown; name?: string; status?: string; logoUrl?: string } | null;
    if (!o?._id || o.status === 'archived') return [];
    return [{ id: String(o._id), name: String(o.name ?? ''), logoUrl: o.logoUrl || undefined, invitedAt: (m as { createdAt?: Date }).createdAt }];
  });
}

/** Join, or turn down, a workspace that invited them. */
export async function answerWorkspaceInvitation(userId: string, organizationId: string, accept: boolean): Promise<void> {
  if (!mongoose.Types.ObjectId.isValid(organizationId)) throw new ApiError(404, 'Invitation not found');
  const invite = await OrganizationMember.findOne({ organization: organizationId, user: userId, status: 'invited' });
  if (!invite) throw new ApiError(404, 'Invitation not found');
  if (accept) {
    if (await Organization.exists({ _id: organizationId, status: 'archived' })) throw new ApiError(403, ARCHIVED_MESSAGE);
    invite.set('status', 'active');
    await invite.save();
  } else {
    await invite.deleteOne();
  }
  const { closeInvitationsFor } = await import('./workspaceInvitations');
  await closeInvitationsFor(organizationId, userId, accept);
  logAudit({ userId, action: accept ? 'organization.invitation_accepted' : 'organization.invitation_declined', resourceType: 'organization', resourceId: organizationId, meta: { workspaceId: organizationId } });
}

/** Give a member a role in this workspace (AUT-347): a role of this workspace or a shared template, and no more than the giver holds. */
export async function setMemberRole(actorUserId: string, organizationId: string, targetUserId: string, roleId: string, actor: import('../auth/grantGuard').GrantActor): Promise<unknown> {
  await assertOrgAdmin(actorUserId, organizationId);
  if (!mongoose.Types.ObjectId.isValid(roleId)) throw new ApiError(400, 'Invalid role');
  const { Role } = await import('../roles/role.model');
  const role = await Role.findOne({ _id: roleId, $or: [{ taskflowOrganizationId: organizationId }, { taskflowOrganizationId: null }] }).lean();
  if (!role) throw new ApiError(400, 'That role is not in this workspace');
  const member = await OrganizationMember.findOne({ organization: organizationId, user: targetUserId, status: 'active' });
  if (!member) throw new ApiError(404, 'Member not found');
  const { assertCanAssignRole } = await import('../auth/grantGuard');
  const { roleTreePermissions } = await import('../auth/accessProfile');
  assertCanAssignRole(actor, { name: role.name, permissions: await roleTreePermissions([role._id]) }, { targetUserId });
  const before = member.roleId ? String(member.roleId) : null;
  member.set('roleId', role._id);
  await member.save();
  logAudit({ userId: actorUserId, action: 'organization.member_role_changed', resourceType: 'organization', resourceId: organizationId, meta: { workspaceId: organizationId, member: String(targetUserId), beforeRoleId: before, afterRoleId: String(role._id), role: role.name } });
  void notifyUsers([targetUserId], 'workspace_member_role_changed', { title: 'Your workspace role changed', body: `You are now ${role.name} in this workspace` }, actorUserId);
  return member.toObject();
}

/** Seats used and the limit, for the Users and Members pages (AUT-349). */
export async function seatsOf(userId: string, organizationId: string) {
  await assertActiveMember(userId, organizationId);
  const { workspaceSeats, userSeats } = await import('../users/userSeats');
  const [ws, server] = await Promise.all([workspaceSeats(organizationId), userSeats()]);
  return { used: ws.used, limit: ws.limit, server: { used: server.userCount, limit: server.maxUsers } };
}

