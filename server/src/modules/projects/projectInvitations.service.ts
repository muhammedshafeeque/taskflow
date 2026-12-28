import { notifyUsers } from '../notifications/domainNotify';
import { suggestDesignation } from './designationTemplates.service';
import { ensureSystemDesignations } from './projectDesignation.service';
import mongoose from 'mongoose';
import { Project } from './project.model';
import { ProjectMember } from './projectMember.model';
import { ProjectDesignation } from './projectDesignation.model';
import { ProjectInvitation } from './projectInvitation.model';
import { Role } from '../roles/role.model';
import { User } from '../auth/user.model';
import { InboxMessage } from '../inbox/message.model';
import { ApiError } from '../../utils/ApiError';
import {
  DEFAULT_PROJECT_MEMBER_PERMISSION_CODES,
  FULL_PROJECT_ROLE_PERMISSION_CODES,
} from '../../constants/permissions';
import { mapLegacyProjectOrGlobalPermissions } from '../../shared/constants/legacyPermissionMap';
import { PROJECT_PERMISSIONS as PROJECT_PERMISSION_CODES, TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { usersWithPermission } from '../auth/usersWithPermission';
import * as inboxService from '../inbox/inbox.service';
import { renderProjectInviteEmail } from '../../services/email.service';
import { env } from '../../config/env';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { shouldSend } from '../notifications/notificationPreference.service';
import { upsertContactByEmail } from '../crm/contacts/contacts.service';
import { PRODUCT_NAME } from '../../config/brand';

async function upsertStaffFromProjectMember(projectId: unknown, userId: unknown) {
  try {
    const project = await Project.findById(projectId).select('taskflowOrganizationId').lean();
    const user = await User.findById(userId).select('name email').lean();
    const ws = project?.taskflowOrganizationId ? String(project.taskflowOrganizationId) : '';
    if (!ws || !user?.email) return;
    await upsertContactByEmail(ws, {
      email: user.email,
      name: user.name,
      origin: 'staff',
      userId: String(user._id),
    });
  } catch {
    /* best-effort */
  }
}

const FULL_PROJECT_PERMS_DOT = mapLegacyProjectOrGlobalPermissions([...FULL_PROJECT_ROLE_PERMISSION_CODES]);
// The legacy colon codes predate comments, so add them explicitly or new members can't see or post comments.
const DEFAULT_MEMBER_PERMS_DOT = mapLegacyProjectOrGlobalPermissions([
  ...DEFAULT_PROJECT_MEMBER_PERMISSION_CODES,
  PROJECT_PERMISSION_CODES.ISSUE.COMMENT.READ,
  PROJECT_PERMISSION_CODES.ISSUE.COMMENT.CREATE,
]);

async function snapshotFromRoleId(roleId: unknown): Promise<string[]> {
  const id =
    roleId && typeof roleId === 'object' && '_id' in (roleId as object)
      ? (roleId as { _id: mongoose.Types.ObjectId })._id
      : roleId;
  const role = await Role.findById(id).select('permissions').lean();
  const raw = Array.isArray(role?.permissions) ? role.permissions : [];
  return mapLegacyProjectOrGlobalPermissions(raw);
}

/**
 * After the lead changes, the previous lead goes back to the project's member designation. Membership is
 * decided by the project's own designations, never by global roles looked up by name (AUT-53).
 */
export async function downgradeToProjectMemberIfHasLeadRole(projectId: string, userId: string): Promise<void> {
  if (!mongoose.Types.ObjectId.isValid(projectId) || !mongoose.Types.ObjectId.isValid(userId)) return;
  const { lead, member } = await ensureSystemDesignations(projectId);
  await ProjectMember.updateOne(
    { project: new mongoose.Types.ObjectId(projectId), user: new mongoose.Types.ObjectId(userId), designationId: lead._id },
    { $set: { designationId: member._id, permissions: member.permissions.length ? member.permissions : DEFAULT_MEMBER_PERMS_DOT } }
  );
}

/** Ensures the user is a project member with full project permissions (e.g. after assigning them as lead). */
export async function ensureUserHasFullProjectAccess(projectId: string, userId: string): Promise<void> {
  const { lead: leadDesignation } = await ensureSystemDesignations(projectId);

  const userObjectId = mongoose.Types.ObjectId.isValid(userId) ? new mongoose.Types.ObjectId(userId) : userId;
  const projectObjectId = mongoose.Types.ObjectId.isValid(projectId)
    ? new mongoose.Types.ObjectId(projectId)
    : projectId;
    
  const existing = await ProjectMember.findOne({ project: projectObjectId, user: userObjectId }).lean();
  if (existing) {
    await ProjectMember.updateOne(
      { _id: existing._id },
      { 
        $set: { 
          designationId: leadDesignation?._id,
          permissions: leadDesignation?.permissions || FULL_PROJECT_PERMS_DOT 
        } 
      }
    );
    return;
  }
  await ProjectMember.create({
    project: projectObjectId,
    user: userObjectId,
    designationId: leadDesignation?._id,
    permissions: leadDesignation?.permissions || FULL_PROJECT_PERMS_DOT,
  });
  await upsertStaffFromProjectMember(projectObjectId, userObjectId);
}

export async function inviteToProject(
  projectId: string,
  email: string,
  invitedByUserId: string,
  roleId?: string,
  designationId?: string
): Promise<unknown> {
  const project = await Project.findById(projectId).lean();
  if (!project) throw new ApiError(404, 'Project not found');

  const user = await User.findOne({ email: email.toLowerCase().trim() }).select('_id name email').lean();
  if (!user) throw new ApiError(400, `User not found. They must have a ${PRODUCT_NAME} account.`);

  const userIdStr = user._id.toString();
  const existingMember = await ProjectMember.findOne({ project: projectId, user: userIdStr }).lean();
  if (existingMember) throw new ApiError(409, 'User is already a member of this project.');

  const pendingInvite = await ProjectInvitation.findOne({
    project: projectId,
    user: userIdStr,
    status: 'pending',
  }).lean();
  if (pendingInvite) throw new ApiError(409, 'User has already been invited.');

  // A global role is kept only when the inviter explicitly chose one; otherwise the designation decides.
  let roleObjectId: mongoose.Types.ObjectId | null = null;
  let roleName: string | undefined;
  if (roleId) {
    const role = await Role.findById(roleId).select('_id name').lean();
    if (!role) throw new ApiError(400, 'Selected role not found');
    roleObjectId = role._id;
    roleName = (role as { name?: string }).name;
  }
  // The designation decides the member's project permissions. Without one the member would fall back to the
  // legacy role snapshot, which has no comment permissions and isn't updated when designations are edited.
  let designationObjectId: mongoose.Types.ObjectId | null = null;
  if (designationId) {
    const designation = await ProjectDesignation.findOne({ _id: designationId, projectId }).select('_id name').lean();
    if (!designation) throw new ApiError(400, 'Selected designation not found in this project');
    designationObjectId = designation._id as mongoose.Types.ObjectId;
    roleName = (designation as { name?: string }).name ?? roleName;
  } else if (!roleId) {
    // Nothing chosen: the designation their HR record suggests, if the project has it, else Project Member.
    const suggested = await suggestDesignation(projectId, userIdStr);
    const picked = suggested?.designationId
      ? await ProjectDesignation.findOne({ _id: suggested.designationId, projectId }).select('_id name').lean()
      : null;
    if (picked) {
      designationObjectId = picked._id as mongoose.Types.ObjectId;
      roleName = (picked as { name?: string }).name;
    } else {
      const { member } = await ensureSystemDesignations(projectId);
      designationObjectId = member._id as mongoose.Types.ObjectId;
      roleName = (await ProjectDesignation.findById(member._id).select('name').lean())?.name;
    }
  }
  await ProjectInvitation.deleteOne({ project: projectId, user: userIdStr });

  const inviter = await User.findById(invitedByUserId).select('name').lean();
  const inviterName = inviter?.name ?? 'A team member';
  const projectName = (project as { name?: string }).name ?? 'Project';

  const invitation = await ProjectInvitation.create({
    project: projectId,
    user: userIdStr,
    invitedBy: invitedByUserId,
    role: roleObjectId,
    designationId: designationObjectId,
    status: 'pending',
  });

  const title = `Project invitation: ${projectName}`;
  const body = `${inviterName} invited you to the project "${projectName}". Open your inbox to accept or decline.`;
  const inviteLink = `${env.appUrl}/inbox`;

  if (await shouldSend(userIdStr, 'project_invitation', 'in_app')) {
    await inboxService.createMessage({
      toUser: userIdStr,
      type: 'project_invitation',
      title,
      body,
      meta: { invitationId: invitation._id.toString(), url: inviteLink },
    });
  }

  const inviteHtml = renderProjectInviteEmail({
    projectName,
    inviterName,
    appUrl: env.appUrl,
    roleName,
  });

  await notifyUser({
    userId: userIdStr,
    eventKey: 'project_invitation',
    title: 'Project invitation',
    body,
    link: inviteLink,
    html: inviteHtml,
    metadata: { type: 'project_invitation', invitationId: invitation._id.toString() },
  }).catch((err) => console.error('Failed to send project invitation notification:', err));

  return ProjectInvitation.findById(invitation._id)
    .populate('user', 'name email')
    .populate('invitedBy', 'name')
    .populate('role', 'name')
    .lean();
}

export async function listMembers(projectId: string): Promise<unknown[]> {
  const members = await ProjectMember.find({ project: projectId })
    .populate('user', 'name email avatarUrl')
    .populate('designationId', 'name code permissions isSystem')
    .lean();
  return members;
}

export async function updateMemberDesignation(projectId: string, memberId: string, designationId: string) {
  const member = await ProjectMember.findOne({ _id: memberId, project: projectId });
  if (!member) throw new ApiError(404, 'Member not found');

  const designation = await ProjectDesignation.findOne({ _id: designationId, projectId }).lean();
  if (!designation) throw new ApiError(404, 'Designation not found');

  member.designationId = new mongoose.Types.ObjectId(designationId);
  member.permissions = designation.permissions;
  await member.save();

  return ProjectMember.findById(memberId)
    .populate('user', 'name email avatarUrl')
    .populate('designationId', 'name code permissions isSystem')
    .lean();
}

export async function removeMember(projectId: string, memberId: string) {
  const member = await ProjectMember.findOne({ _id: memberId, project: projectId }).populate('user', 'email').lean();
  if (!member) throw new ApiError(404, 'Member not found');

  const project = await Project.findById(projectId).select('lead').lean();
  if (project && String(project.lead) === String((member.user as any)._id)) {
    throw new ApiError(400, 'Cannot remove the project lead');
  }

  await ProjectMember.findByIdAndDelete(memberId);
  const proj = await Project.findById(projectId).select('name').lean();
  void notifyUsers([(member.user as { _id?: unknown })._id], 'project_removed', { title: `Removed from project: ${proj?.name ?? ''}`, link: '/projects' });
}

export async function listInvitations(projectId: string): Promise<unknown[]> {
  const invitations = await ProjectInvitation.find({ project: projectId, status: 'pending' })
    .populate('user', 'name email')
    .populate('invitedBy', 'name')
    .lean();
  return invitations;
}

export async function cancelInvitation(
  projectId: string,
  invitationId: string,
  _userId: string
): Promise<void> {
  const invitation = await ProjectInvitation.findOne({
    _id: invitationId,
    project: projectId,
    status: 'pending',
  }).lean();
  if (!invitation) throw new ApiError(404, 'Invitation not found or already accepted/declined.');
  await ProjectInvitation.findByIdAndUpdate(invitationId, { $set: { status: 'declined' } });
}

/**
 * The designation an accepted invitation places the member in: the one chosen when inviting, or, when no
 * global role was explicitly chosen, the project's member designation. An invitation with an explicitly
 * chosen role keeps that role's permissions. Invitations made on the old auto-created roles are moved to
 * designations by the AUT-53 migration, so nothing here looks a role up by its name.
 */
async function resolveInvitationDesignation(
  projectId: string,
  invitation: { role?: unknown; designationId?: unknown }
): Promise<{ _id: mongoose.Types.ObjectId; permissions: string[] } | null> {
  const idOf = (v: unknown) =>
    v && typeof v === 'object' && '_id' in (v as object) ? String((v as { _id: unknown })._id) : v ? String(v) : '';
  const chosenId = idOf(invitation.designationId);
  if (chosenId) {
    const chosen = await ProjectDesignation.findOne({ _id: chosenId, projectId }).select('_id permissions').lean();
    if (chosen) return { _id: chosen._id as mongoose.Types.ObjectId, permissions: chosen.permissions ?? [] };
  }
  if (idOf(invitation.role)) return null;
  const { member } = await ensureSystemDesignations(projectId);
  return { _id: member._id as mongoose.Types.ObjectId, permissions: member.permissions };
}

export async function acceptInvitation(invitationId: string, userId: string): Promise<{ projectId: string }> {
  const invitation = await ProjectInvitation.findById(invitationId)
    .populate('project', 'name')
    .populate('user', 'name')
    .populate('invitedBy', 'name')
    .lean();
  if (!invitation) throw new ApiError(404, 'Invitation not found.');
  const inviteeId = (invitation.user as { _id?: unknown })._id?.toString?.() ?? String(invitation.user);
  if (inviteeId !== userId) throw new ApiError(403, 'You can only accept invitations sent to you.');

  const projectId = (invitation.project as { _id?: unknown })._id?.toString?.() ?? String(invitation.project);

  if (invitation.status === 'accepted') {
    return { projectId };
  }
  if (invitation.status !== 'pending') throw new ApiError(400, 'Invitation was already declined.');

  const projectName = (invitation.project as { name?: string })?.name ?? 'Project';
  const inviteeName = (invitation.user as { name?: string })?.name ?? 'A user';
  const inviterId = (invitation.invitedBy as { _id?: unknown })._id?.toString?.() ?? String(invitation.invitedBy);

  const designation = await resolveInvitationDesignation(projectId, invitation);
  await ProjectMember.create({
    project: new mongoose.Types.ObjectId(projectId),
    user: new mongoose.Types.ObjectId(userId),
    role: invitation.role ?? null,
    designationId: designation?._id ?? null,
    permissions: designation ? designation.permissions : await snapshotFromRoleId(invitation.role),
  });
  await upsertStaffFromProjectMember(projectId, userId);
  await ProjectInvitation.findByIdAndUpdate(invitationId, { $set: { status: 'accepted' } });

  await InboxMessage.findOneAndUpdate(
    {
      toUser: mongoose.Types.ObjectId.isValid(userId) ? new mongoose.Types.ObjectId(userId) : userId,
      type: 'project_invitation',
      'meta.invitationId': invitationId,
    },
    { $set: { readAt: new Date(), 'meta.status': 'accepted' } }
  );

  const acceptanceTitle = 'Invitation accepted';
  const acceptanceBody = `${inviteeName} accepted your invitation to the project "${projectName}".`;
  await inboxService.createMessage({
    toUser: inviterId,
    type: 'project_invitation_accepted',
    title: acceptanceTitle,
    body: acceptanceBody,
    meta: { projectId, inviteeId, invitationId },
  });
  notifyUser({
    userId: inviterId,
    eventKey: 'project_invitation_accepted',
    title: acceptanceTitle,
    body: acceptanceBody,
    link: `${env.appUrl}/projects/${projectId}/settings`,
    metadata: { projectId, inviteeId, invitationId },
  }).catch(() => {});

  // People who oversee every project hear about it too: found by permission, never by a role's name (AUT-34).
  const projectDoc = await Project.findById(projectId).select('taskflowOrganizationId').lean();
  const workspaceId = projectDoc?.taskflowOrganizationId ? String(projectDoc.taskflowOrganizationId) : null;
  const overseers = await usersWithPermission(TASK_FLOW_PERMISSIONS.TASKFLOW.PROJECT.LIST_ALL, workspaceId);
  {
    const recipientIds = [...new Set(overseers)].filter((id) => id !== inviterId && id !== userId);
    const superAdminBody = `${inviteeName} accepted an invitation to the project "${projectName}".`;
    for (const toUserId of recipientIds) {
      await inboxService.createMessage({
        toUser: toUserId,
        type: 'project_invitation_accepted',
        title: acceptanceTitle,
        body: superAdminBody,
        meta: { projectId, inviteeId, invitationId },
      });
      notifyUser({
        userId: toUserId,
        eventKey: 'project_invitation_accepted',
        title: acceptanceTitle,
        body: superAdminBody,
        link: `${env.appUrl}/projects/${projectId}/settings`,
        metadata: { projectId, inviteeId, invitationId },
      }).catch(() => {});
    }
  }

  return { projectId };
}

export async function declineInvitation(invitationId: string, userId: string): Promise<void> {
  const invitation = await ProjectInvitation.findById(invitationId).lean();
  if (!invitation) throw new ApiError(404, 'Invitation not found.');
  if (invitation.status !== 'pending') throw new ApiError(400, 'Invitation was already accepted or declined.');
  const inviteeId = (invitation.user as { _id?: unknown })._id?.toString?.() ?? String(invitation.user);
  if (inviteeId !== userId) throw new ApiError(403, 'You can only decline invitations sent to you.');
  await ProjectInvitation.findByIdAndUpdate(invitationId, { $set: { status: 'declined' } });
}

export async function ensureUserIsDefaultProjectMember(projectId: string, userId: string): Promise<void> {
  const defaultDesignation = await ProjectDesignation.findOne({ projectId, code: 'project_member' }).lean();

  const userObjectId = mongoose.Types.ObjectId.isValid(userId) ? new mongoose.Types.ObjectId(userId) : userId;
  const projectObjectId = mongoose.Types.ObjectId.isValid(projectId)
    ? new mongoose.Types.ObjectId(projectId)
    : projectId;

  const existing = await ProjectMember.findOne({ project: projectObjectId, user: userObjectId }).lean();
  if (existing) {
    return;
  }

  const memberPerms = defaultDesignation?.permissions || DEFAULT_MEMBER_PERMS_DOT;

  await ProjectInvitation.deleteMany({ project: projectObjectId, user: userObjectId });

  await ProjectMember.create({
    project: projectObjectId,
    user: userObjectId,
    designationId: defaultDesignation?._id,
    permissions: memberPerms,
  });
  await upsertStaffFromProjectMember(projectObjectId, userObjectId);
}
