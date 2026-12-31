import { notifyUsers } from '../notifications/domainNotify';
import mongoose from 'mongoose';
import { Organization } from './organization.model';
import { OrganizationMember } from './organizationMember.model';
import { User } from '../auth/user.model';
import { ApiError } from '../../utils/ApiError';
import type { CreateOrganizationInput, UpdateOrganizationInput } from './organizations.validation';
import { PRODUCT_NAME } from '../../config/brand';
import { logAudit } from '../auditLogs/logAudit';
import { ARCHIVED_MESSAGE, forgetWorkspaceStatus } from './workspaceStatus';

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
  if (ok.role !== 'org_admin' && (await Organization.exists({ _id: organizationId, status: 'archived' }))) {
    throw new ApiError(403, ARCHIVED_MESSAGE);
  }
}

export async function assertOrgAdmin(userId: string, organizationId: string): Promise<void> {
  const m = await OrganizationMember.findOne({
    organization: organizationId,
    user: userId,
    status: 'active',
    role: 'org_admin',
  }).lean();
  if (!m) throw new ApiError(403, 'Workspace admin access required');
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
  return OrganizationMember.find({ organization: organizationId, status: 'active' })
    .populate('user', 'name email')
    .sort({ role: 1, createdAt: 1 })
    .lean();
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
    void notifyUsers([targetUserId], 'workspace_member_role_changed', { title: 'Your workspace role changed', body: role === 'org_admin' ? 'You are now a workspace admin' : 'You are now a workspace member' }, actorUserId);
  }
  return updated;
}

export async function updateOrganization(
  actorUserId: string,
  organizationId: string,
  input: UpdateOrganizationInput
): Promise<unknown> {
  await assertOrgAdmin(actorUserId, organizationId);
  const org = await Organization.findById(organizationId);
  if (!org) throw new ApiError(404, 'Workspace not found');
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
export async function removeOrganizationMember(
  actorUserId: string,
  organizationId: string,
  targetUserId: string
): Promise<void> {
  const isSelf = actorUserId === targetUserId;
  const target = await OrganizationMember.findOne({
    organization: organizationId,
    user: targetUserId,
    status: 'active',
  }).lean();
  if (!target) throw new ApiError(404, 'Member not found');

  if (isSelf) {
    await assertActiveMember(actorUserId, organizationId);
  } else {
    await assertOrgAdmin(actorUserId, organizationId);
  }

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

  await OrganizationMember.deleteOne({ organization: organizationId, user: targetUserId });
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
  logAudit({ userId, action: accept ? 'organization.invitation_accepted' : 'organization.invitation_declined', resourceType: 'organization', resourceId: organizationId, meta: { workspaceId: organizationId } });
}
