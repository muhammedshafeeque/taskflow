import mongoose from 'mongoose';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { getPlatformSettings } from '../platformSettings/platformSettings.service';

export type SecurityPerson = { _id: string; name: string; email: string; twoFactorEnabled: boolean };

/**
 * Core → Security: the workspace 2FA policy and who in this workspace has an authenticator set up.
 * Only active staff people count (no customers, disabled accounts or service accounts).
 */
export async function securityOverview(organizationId: string | undefined) {
  const { requireTwoFactor } = await getPlatformSettings();
  let people: SecurityPerson[] = [];
  if (organizationId && mongoose.Types.ObjectId.isValid(organizationId)) {
    const members = await OrganizationMember.find({ organization: organizationId, status: 'active' })
      .populate('user', 'name email enabled isServiceAccount userType twoFactorEnabled')
      .lean();
    people = members
      .map((m) => m.user as unknown as {
        _id: unknown; name?: string; email?: string; enabled?: boolean; isServiceAccount?: boolean; userType?: string; twoFactorEnabled?: boolean;
      } | null)
      .filter((u) => u && u.enabled !== false && !u.isServiceAccount && u.userType !== 'customer')
      .map((u) => ({ _id: String(u!._id), name: u!.name || u!.email || '', email: u!.email ?? '', twoFactorEnabled: Boolean(u!.twoFactorEnabled) }))
      .sort((a, b) => Number(a.twoFactorEnabled) - Number(b.twoFactorEnabled) || a.name.localeCompare(b.name));
  }
  const enabled = people.filter((p) => p.twoFactorEnabled).length;
  return { requireTwoFactor, total: people.length, enabled, without: people.length - enabled, people };
}
