/**
 * Email invitations to a workspace (AUT-348), for people with or without an account. An invitation holds a hashed
 * token for 7 days; the link lets a new person make an account and an existing one sign in, and then joins them.
 */
import crypto from 'crypto';
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { logAudit } from '../auditLogs/logAudit';
import { appLink } from '../../config/links';
import { PRODUCT_NAME } from '../../config/brand';
import { Organization } from './organization.model';
import { OrganizationMember } from './organizationMember.model';
import { User } from '../auth/user.model';
import { assertOrgAdmin } from './organizations.service';
import { assertWorkspaceSeat } from '../users/userSeats';
import { escapeHtml, sendWorkspaceInvitationEmail as sendEmail } from '../../services/email.service';

export const INVITE_DAYS = 7;
/** Most invitations one workspace sends in an hour. */
export const INVITES_PER_HOUR = 50;

export type InvitationStatus = 'pending' | 'accepted' | 'declined' | 'revoked' | 'expired';

export interface IWorkspaceInvitation {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  email: string;
  role: 'org_admin' | 'org_member';
  roleId?: mongoose.Types.ObjectId | null;
  invitedBy: mongoose.Types.ObjectId;
  tokenHash: string;
  expiresAt: Date;
  status: InvitationStatus;
  answeredAt?: Date;
  sentCount: number;
  createdAt: Date;
}
const schema = new mongoose.Schema<IWorkspaceInvitation>(
  {
    taskflowOrganizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    email: { type: String, required: true, lowercase: true, trim: true, index: true },
    role: { type: String, enum: ['org_admin', 'org_member'], default: 'org_member' },
    roleId: { type: mongoose.Schema.Types.ObjectId, ref: 'Role', default: null },
    invitedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    tokenHash: { type: String, required: true, unique: true },
    expiresAt: { type: Date, required: true },
    status: { type: String, enum: ['pending', 'accepted', 'declined', 'revoked', 'expired'], default: 'pending', index: true },
    answeredAt: Date,
    sentCount: { type: Number, default: 1 },
  },
  { timestamps: true }
);
export const WorkspaceInvitation = (mongoose.models.WorkspaceInvitation as mongoose.Model<IWorkspaceInvitation>) ?? mongoose.model<IWorkspaceInvitation>('WorkspaceInvitation', schema);

const hash = (token: string) => crypto.createHash('sha256').update(token).digest('hex');
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const domainOf = (email: string) => email.split('@')[1]?.toLowerCase() ?? '';

/** The workspace's single sign-on may limit which email domains can join (AUT-177). */
async function assertDomainAllowed(orgId: string, email: string) {
  const { SsoConnection } = await import('../auth/sso/ssoConnection.model');
  const conns = await SsoConnection.find({ taskflowOrganizationId: orgId, enabled: true }).select('allowedDomains').lean();
  const domains = conns.flatMap((c) => c.allowedDomains ?? []).map((d) => d.toLowerCase());
  if (domains.length && !domains.includes(domainOf(email))) throw new ApiError(400, `People at ${domainOf(email)} can't join this workspace`);
}

/** A new account needs a free seat on this server. */
async function assertSeatFor(email: string) {
  if (await User.exists({ email })) return;
  const { assertUserSeatAvailable } = await import('../users/userSeats');
  await assertUserSeatAvailable('User limit reached. Cannot invite more people.');
}

async function sendInviteMail(inv: { email: string; expiresAt: Date }, token: string, orgName: string, inviterName: string, hasAccount: boolean) {
  const link = appLink(`/join/${token}`);
  const html = `<p>${escapeHtml(inviterName)} invited you to the workspace <strong>${escapeHtml(orgName)}</strong> in ${PRODUCT_NAME}.</p>
<p>${hasAccount ? 'Sign in with your account to join.' : 'Make your account to join.'} The link works until ${inv.expiresAt.toDateString()}.</p>
<p><a href="${escapeHtml(link)}">Join ${escapeHtml(orgName)}</a></p>`;
  await sendEmail(inv.email, `${inviterName} invited you to ${orgName} on ${PRODUCT_NAME}`, html);
}

/** Invite someone by email. Existing users also see it in the app and can answer there. */
export async function inviteToWorkspace(actorUserId: string, orgId: string, input: { email?: unknown; role?: unknown; roleId?: unknown }) {
  await assertOrgAdmin(actorUserId, orgId);
  const email = String(input.email ?? '').trim().toLowerCase();
  if (!EMAIL.test(email)) throw new ApiError(400, 'Enter a valid email address');
  const role = input.role === 'org_admin' ? 'org_admin' : 'org_member';
  const org = await Organization.findById(orgId).select('name status').lean();
  if (!org) throw new ApiError(404, 'Workspace not found');
  if (org.status === 'archived') throw new ApiError(403, 'This workspace is archived');
  const existing = await User.findOne({ email }).select('_id name').lean();
  if (existing && (await OrganizationMember.exists({ organization: orgId, user: existing._id, status: { $in: ['active', 'suspended'] } }))) {
    throw new ApiError(409, 'They are already in this workspace');
  }
  await assertDomainAllowed(orgId, email);
  await assertSeatFor(email);
  // Replacing their own pending invitation doesn't take a second seat.
  await assertWorkspaceSeat(orgId, { taking: Boolean(await WorkspaceInvitation.exists({ taskflowOrganizationId: orgId, email, status: 'pending', expiresAt: { $gt: new Date() } })) });
  const sentLastHour = await WorkspaceInvitation.countDocuments({ taskflowOrganizationId: orgId, createdAt: { $gte: new Date(Date.now() - 3_600_000) } });
  if (sentLastHour >= INVITES_PER_HOUR) throw new ApiError(429, 'Too many invitations in the last hour; try again later');

  // One open invitation per person: a new one replaces the old.
  await WorkspaceInvitation.updateMany({ taskflowOrganizationId: orgId, email, status: 'pending' }, { $set: { status: 'revoked', answeredAt: new Date() } });
  const token = crypto.randomBytes(32).toString('base64url');
  const inv = await WorkspaceInvitation.create({
    taskflowOrganizationId: orgId,
    email,
    role,
    roleId: input.roleId && mongoose.isValidObjectId(input.roleId) ? input.roleId : null,
    invitedBy: actorUserId,
    tokenHash: hash(token),
    expiresAt: new Date(Date.now() + INVITE_DAYS * 86_400_000),
  });
  if (existing) {
    await OrganizationMember.updateOne(
      { organization: orgId, user: existing._id },
      { $setOnInsert: { organization: orgId, user: existing._id, role, status: 'invited' } },
      { upsert: true }
    );
  }
  const inviter = await User.findById(actorUserId).select('name').lean();
  await sendInviteMail(inv, token, org.name, inviter?.name ?? 'Someone', Boolean(existing)).catch(() => undefined);
  if (existing) {
    const { notifyUser } = await import('../notifications/notificationDispatch.service');
    void notifyUser({ userId: String(existing._id), eventKey: 'workspace_member_role_changed', title: `You're invited to ${org.name}`, body: `${inviter?.name ?? 'Someone'} invited you.`, link: '/no-workspace', metadata: { workspaceId: orgId }, skipEmail: true }).catch(() => undefined);
  }
  logAudit({ userId: actorUserId, action: 'organization.invitation_sent', resourceType: 'organization', resourceId: orgId, meta: { workspaceId: orgId, email, role } });
  return { ...inv.toObject(), tokenHash: undefined };
}

export async function listInvitations(actorUserId: string, orgId: string) {
  await assertOrgAdmin(actorUserId, orgId);
  await expireOld(orgId);
  return WorkspaceInvitation.find({ taskflowOrganizationId: orgId }).select('-tokenHash').sort({ createdAt: -1 }).limit(200).lean();
}

async function expireOld(orgId?: string) {
  await WorkspaceInvitation.updateMany({ ...(orgId ? { taskflowOrganizationId: orgId } : {}), status: 'pending', expiresAt: { $lt: new Date() } }, { $set: { status: 'expired' } });
}

async function loadForAdmin(actorUserId: string, orgId: string, invitationId: string) {
  await assertOrgAdmin(actorUserId, orgId);
  const inv = mongoose.isValidObjectId(invitationId) ? await WorkspaceInvitation.findOne({ _id: invitationId, taskflowOrganizationId: orgId }) : null;
  if (!inv) throw new ApiError(404, 'Invitation not found');
  return inv;
}

/** Send it again with a new link and a fresh 7 days; the old link stops working. */
export async function resendInvitation(actorUserId: string, orgId: string, invitationId: string) {
  const inv = await loadForAdmin(actorUserId, orgId, invitationId);
  if (!['pending', 'expired'].includes(inv.status)) throw new ApiError(400, `This invitation was ${inv.status}`);
  await assertDomainAllowed(orgId, inv.email);
  await assertSeatFor(inv.email);
  await assertWorkspaceSeat(orgId, { taking: inv.status === 'pending' && inv.expiresAt > new Date() });
  const token = crypto.randomBytes(32).toString('base64url');
  inv.set({ tokenHash: hash(token), expiresAt: new Date(Date.now() + INVITE_DAYS * 86_400_000), status: 'pending', sentCount: (inv.sentCount ?? 1) + 1 });
  await inv.save();
  const [org, inviter, existing] = await Promise.all([
    Organization.findById(orgId).select('name').lean(),
    User.findById(actorUserId).select('name').lean(),
    User.exists({ email: inv.email }),
  ]);
  await sendInviteMail(inv, token, org?.name ?? 'a workspace', inviter?.name ?? 'Someone', Boolean(existing)).catch(() => undefined);
  logAudit({ userId: actorUserId, action: 'organization.invitation_resent', resourceType: 'organization', resourceId: orgId, meta: { workspaceId: orgId, email: inv.email } });
}

export async function revokeInvitation(actorUserId: string, orgId: string, invitationId: string) {
  const inv = await loadForAdmin(actorUserId, orgId, invitationId);
  if (inv.status !== 'pending' && inv.status !== 'expired') throw new ApiError(400, `This invitation was ${inv.status}`);
  inv.set({ status: 'revoked', answeredAt: new Date() });
  await inv.save();
  const user = await User.findOne({ email: inv.email }).select('_id').lean();
  if (user) await OrganizationMember.deleteOne({ organization: orgId, user: user._id, status: 'invited' });
  logAudit({ userId: actorUserId, action: 'organization.invitation_revoked', resourceType: 'organization', resourceId: orgId, meta: { workspaceId: orgId, email: inv.email } });
}

/** A usable invitation for this link, or 404 for one that is wrong, used, revoked or out of date. */
async function byToken(token: string) {
  const inv = await WorkspaceInvitation.findOne({ tokenHash: hash(String(token ?? '')) });
  if (!inv) throw new ApiError(404, 'This invitation link is not valid');
  if (inv.status === 'pending' && inv.expiresAt < new Date()) {
    inv.set('status', 'expired');
    await inv.save();
  }
  if (inv.status !== 'pending') throw new ApiError(410, inv.status === 'expired' ? 'This invitation has expired; ask for a new one' : `This invitation was ${inv.status}`);
  return inv;
}

/** What the join page shows before anyone signs in. Says nothing more than the email already did. */
export async function describeInvitation(token: string) {
  const inv = await byToken(token);
  const [org, inviter, hasAccount] = await Promise.all([
    Organization.findById(inv.taskflowOrganizationId).select('name logoUrl').lean(),
    User.findById(inv.invitedBy).select('name').lean(),
    User.exists({ email: inv.email }),
  ]);
  return { workspaceName: org?.name ?? '', logoUrl: org?.logoUrl, inviterName: inviter?.name ?? '', email: inv.email, hasAccount: Boolean(hasAccount), expiresAt: inv.expiresAt };
}

/** Join with the chosen role. Only the person the invitation was sent to can use it. */
async function join(inv: InstanceType<typeof WorkspaceInvitation>, userId: string) {
  const orgId = String(inv.taskflowOrganizationId);
  await assertDomainAllowed(orgId, inv.email);
  await assertWorkspaceSeat(orgId, { taking: true });
  if (await Organization.exists({ _id: orgId, status: 'archived' })) throw new ApiError(403, 'This workspace is archived');
  await OrganizationMember.updateOne(
    { organization: orgId, user: userId },
    { $set: { status: 'active', role: inv.role, ...(inv.roleId ? { roleId: inv.roleId } : {}) }, $setOnInsert: { organization: orgId, user: userId } },
    { upsert: true }
  );
  inv.set({ status: 'accepted', answeredAt: new Date() });
  await inv.save();
  logAudit({ userId, action: 'organization.invitation_accepted', resourceType: 'organization', resourceId: orgId, meta: { workspaceId: orgId, email: inv.email } });
  return { workspaceId: orgId };
}

export async function acceptInvitation(token: string, userId: string) {
  const inv = await byToken(token);
  const me = await User.findById(userId).select('email').lean();
  if (!me || me.email.toLowerCase() !== inv.email) throw new ApiError(403, 'This invitation was sent to another email address');
  return join(inv, userId);
}

export async function declineInvitation(token: string, userId: string) {
  const inv = await byToken(token);
  const me = await User.findById(userId).select('email').lean();
  if (!me || me.email.toLowerCase() !== inv.email) throw new ApiError(403, 'This invitation was sent to another email address');
  inv.set({ status: 'declined', answeredAt: new Date() });
  await inv.save();
  await OrganizationMember.deleteOne({ organization: inv.taskflowOrganizationId, user: userId, status: 'invited' });
  logAudit({ userId, action: 'organization.invitation_declined', resourceType: 'organization', resourceId: String(inv.taskflowOrganizationId), meta: { workspaceId: String(inv.taskflowOrganizationId), email: inv.email } });
}

/** A new person makes their account from the link: the email is the one invited, which the link proves. */
export async function signUpFromInvitation(token: string, input: { name?: unknown; password?: unknown }) {
  const inv = await byToken(token);
  if (await User.exists({ email: inv.email })) throw new ApiError(409, 'This email already has an account; sign in to join');
  const name = String(input.name ?? '').trim().slice(0, 200);
  const password = String(input.password ?? '');
  if (!name) throw new ApiError(400, 'Enter your name');
  await assertSeatFor(inv.email);
  const { assertPasswordAllowed } = await import('../auth/passwordPolicy');
  await assertPasswordAllowed(password, { email: inv.email, name });
  const { defaultRoleAssignment } = await import('../platformSettings/platformSettings.service');
  const assignment = await defaultRoleAssignment(String(inv.taskflowOrganizationId));
  const user = await User.create({ email: inv.email, password, passwordChangedAt: new Date(), name, role: 'user', roleId: assignment.roleId, permissions: assignment.permissions, mustChangePassword: false });
  await join(inv, String(user._id));
  logAudit({ userId: String(user._id), action: 'auth.signup_from_invitation', resourceType: 'user', resourceId: String(user._id), meta: { workspaceId: String(inv.taskflowOrganizationId) } });
  return { userId: String(user._id), email: inv.email };
}

/** Answering from the app (AUT-342 endpoints) closes the matching email invitation too. */
export async function closeInvitationsFor(orgId: string, userId: string, accepted: boolean) {
  const me = await User.findById(userId).select('email').lean();
  if (!me) return;
  await WorkspaceInvitation.updateMany({ taskflowOrganizationId: orgId, email: me.email.toLowerCase(), status: 'pending' }, { $set: { status: accepted ? 'accepted' : 'declined', answeredAt: new Date() } });
}
