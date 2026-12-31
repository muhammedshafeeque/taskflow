import { User } from '../auth/user.model';
import { ApiError } from '../../utils/ApiError';

/**
 * The user licence (MAX_USERS) in one place (AUT-83): the Users page count, invites, sign-up and SSO account
 * creation all count the same way. Service accounts (the PA, integrations) are not people and take no seat.
 */
export function userLimit(): number | null {
  const n = parseInt(process.env.MAX_USERS ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function countLicensedUsers(): Promise<number> {
  return User.countDocuments({ isServiceAccount: { $ne: true } });
}

export async function userSeats(): Promise<{ userCount: number; maxUsers: number | null }> {
  return { userCount: await countLicensedUsers(), maxUsers: userLimit() };
}

/** Throws a 403 when creating one more account would go over the licence. */
export async function assertUserSeatAvailable(message = 'User limit reached. Cannot add more users.'): Promise<void> {
  const max = userLimit();
  if (max !== null && (await countLicensedUsers()) >= max) throw new ApiError(403, message);
}

// ── Seats per workspace (AUT-349) ───────────────────────────────────────────

export const WORKSPACE_SEAT_MESSAGE = 'This workspace has no free seats. Ask a platform administrator for more.';

/**
 * Seats one workspace uses: its active members and its pending invitations to people not already in it.
 * Service accounts take no seat; suspended members free theirs.
 */
export async function workspaceSeats(orgId: string): Promise<{ used: number; limit: number | null }> {
  const mongoose = (await import('mongoose')).default;
  if (!mongoose.isValidObjectId(orgId)) return { used: 0, limit: null };
  const { Organization } = await import('../organizations/organization.model');
  const { OrganizationMember } = await import('../organizations/organizationMember.model');
  const org = await Organization.findById(orgId).select('seatLimit').lean();
  const members = await OrganizationMember.find({ organization: orgId, status: 'active' }).select('user').lean();
  const people = await User.find({ _id: { $in: members.map((m) => m.user) }, isServiceAccount: { $ne: true } }).select('email').lean();
  const inside = new Set(people.map((p) => String(p.email).toLowerCase()));
  const { WorkspaceInvitation } = await import('../organizations/workspaceInvitations');
  const pending = await WorkspaceInvitation.find({ taskflowOrganizationId: orgId, status: 'pending', expiresAt: { $gt: new Date() } }).select('email').lean();
  const waiting = new Set(pending.map((p) => p.email).filter((e) => !inside.has(e)));
  const limit = typeof org?.seatLimit === 'number' && org.seatLimit > 0 ? org.seatLimit : null;
  return { used: people.length + waiting.size, limit };
}

/**
 * 403 when one more person can't join this workspace. `taking` is a seat already held for them (their own pending
 * invitation), so accepting it doesn't count twice. The server-wide limit still applies to new accounts.
 */
export async function assertWorkspaceSeat(orgId: string, opts: { taking?: boolean } = {}): Promise<void> {
  const { used, limit } = await workspaceSeats(orgId);
  if (limit !== null && used - (opts.taking ? 1 : 0) >= limit) throw new ApiError(403, WORKSPACE_SEAT_MESSAGE);
}

