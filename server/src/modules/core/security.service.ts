import mongoose from 'mongoose';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { AuditLog } from '../auditLogs/auditLog.model';
import { getPlatformSettings } from '../platformSettings/platformSettings.service';

export type SecurityPerson = { _id: string; name: string; email: string; twoFactorEnabled: boolean };

/**
 * Core → Security: the workspace 2FA policy and who in this workspace has an authenticator set up.
 * Only active staff people count (no customers, disabled accounts or service accounts).
 */
export async function securityOverview(organizationId: string | undefined) {
  const { requireTwoFactor } = await getPlatformSettings(organizationId ?? null);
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

/**
 * Core → Security (AUT-178): failed sign-ins in the last `days` days for people of this workspace, most first,
 * with when the last one was, from which IP and browser, and why.
 */
export async function recentFailedSignIns(organizationId: string | undefined, days = 7) {
  if (!organizationId || !mongoose.Types.ObjectId.isValid(organizationId)) return [];
  const span = Math.min(90, Math.max(1, Math.floor(Number(days) || 7)));
  const since = new Date(Date.now() - span * 86_400_000);
  const members = await OrganizationMember.find({ organization: organizationId, status: 'active' }).populate('user', 'name email').lean();
  const people = new Map(
    members
      .map((m) => m.user as unknown as { _id: mongoose.Types.ObjectId; name?: string; email?: string } | null)
      .filter(Boolean)
      .map((u) => [String(u!._id), u!])
  );
  if (!people.size) return [];
  const rows = await AuditLog.aggregate<{ _id: mongoose.Types.ObjectId; count: number; lastAt: Date; last: { ip?: string; meta?: Record<string, unknown> }; reasons: string[] }>([
    { $match: { action: 'auth.login_failed', user: { $in: [...people.values()].map((u) => u._id) }, createdAt: { $gte: since } } },
    { $sort: { createdAt: -1 } },
    { $group: { _id: '$user', count: { $sum: 1 }, lastAt: { $first: '$createdAt' }, last: { $first: { ip: '$ip', meta: '$meta' } }, reasons: { $addToSet: '$meta.reason' } } },
    { $sort: { count: -1, lastAt: -1 } },
    { $limit: 100 },
  ]);
  return rows.map((r) => {
    const u = people.get(String(r._id));
    return {
      userId: String(r._id),
      name: u?.name || u?.email || '',
      email: u?.email ?? '',
      count: r.count,
      lastAt: r.lastAt,
      lastIp: r.last?.ip ?? null,
      lastBrowser: (r.last?.meta?.userAgent as string | undefined) ?? null,
      reasons: (r.reasons ?? []).filter(Boolean),
    };
  });
}
