import mongoose from 'mongoose';
import { env } from '../../config/env';
import { guardSoon } from '../guard/guard.realtime';
import { ApiError } from '../../utils/ApiError';
import { permissionGroup, permissionLabel } from '../../shared/constants/permissionCatalog';
import { logAudit } from '../auditLogs/logAudit';
import { roleTreePermissions } from '../auth/accessProfile';
import { resolveEffectiveGlobalPermissions } from '../auth/effectivePermissions';
import { assertCanGrant, assertCanManageAdmin, assertNotSelf, type GrantActor } from '../auth/grantGuard';
import { currentExceptions, isOver, sameException, toOverrides, type ExceptionEffect, type PermissionException } from '../auth/permissionExceptions';
import { mergeTaskflowPermissionFloor } from '../auth/permissionMerge';
import { User } from '../auth/user.model';
import { CoreCompanySettings } from '../core/models/coreCompanySettings.model';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { wallClock, zonedToUtc, zoneOr } from '../hrms/punchTime';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { claimReminder } from '../reminders/reminderLog.model';

const DAY = 86_400_000;
/** How long before an exception ends the person and whoever granted it hear about it. */
const REMIND_DAYS = 3;

export async function companyZone(orgId: unknown): Promise<string> {
  const company = orgId ? await CoreCompanySettings.findOne({ taskflowOrganizationId: orgId }).select('timezone').lean() : null;
  return zoneOr(company?.timezone);
}

/** The last day an exception applies, in the company's time zone. */
export const lastDayOf = (expiresAt: Date | null | undefined, zone: string): string | null => (expiresAt ? wallClock(new Date(new Date(expiresAt).getTime() - 1), zone).ymd : null);

/** An end date (the last day it applies, in the company's time zone) or an exact time; null = no end. */
export async function parseExpiry(raw: unknown, orgId: string | null | undefined): Promise<Date | null> {
  if (raw === null || raw === undefined || raw === '') return null;
  const text = String(raw);
  let at = new Date(text);
  if (Number.isNaN(at.getTime())) throw new ApiError(400, 'The end date is not a valid date');
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    if (at.toISOString().slice(0, 10) !== text) throw new ApiError(400, 'The end date is not a valid date');
    at = zonedToUtc(new Date(at.getTime() + DAY).toISOString().slice(0, 10), 0, 0, 0, await companyZone(orgId));
  }
  if (at <= new Date()) throw new ApiError(400, 'The end date must be in the future');
  return at;
}

const endsAt = (e: PermissionException) => (e.expiresAt ? new Date(e.expiresAt).getTime() : Infinity);

/** Nobody hands out what they don't hold: not by granting, extending a grant, lifting a revoke or having it lift by itself. */
export function assertCanChangeExceptions(actor: GrantActor, targetUserId: string, before: PermissionException[], after: PermissionException[]): void {
  const was = (e: PermissionException) => before.find((b) => sameException(b, e));
  const handedOut = [
    ...after.filter((e) => e.effect === 'grant' && (!was(e) || endsAt(e) > endsAt(was(e)!))),
    ...before.filter((b) => b.effect === 'revoke' && !after.some((e) => sameException(e, b))),
    ...after.filter((e) => e.effect === 'revoke' && endsAt(e) < (was(e) ? endsAt(was(e)!) : Infinity)),
  ];
  assertCanGrant(actor, handedOut.map((e) => e.permission), { targetUserId });
}

/**
 * The stored copy of someone's permissions decides who is added to every project as a member, which stays when
 * access ends. So it leaves out grants with an end date: full access works without membership while it lasts.
 */
export async function lastingPermissions(user: { role?: string; roleId?: unknown }, list: PermissionException[]): Promise<string[]> {
  const roleId = (user.roleId as { _id?: unknown } | null)?._id ?? user.roleId;
  return mergeTaskflowPermissionFloor(
    resolveEffectiveGlobalPermissions({
      rolePermissions: await roleTreePermissions([roleId as string | null]),
      role: user.role === 'admin' ? 'admin' : 'user',
      permissionOverrides: toOverrides(list.filter((e) => e.effect === 'revoke' || !e.expiresAt)),
    })
  );
}

const forAudit = (e: PermissionException) => ({ permission: e.permission, effect: e.effect, reason: e.reason, expiresAt: e.expiresAt ?? null });

async function workspaceMembers(orgId: string) {
  return OrganizationMember.find({ organization: toOrgOid(orgId), status: 'active' }).distinct('user');
}

type Holder = { _id: unknown; name: string; email: string; permissionOverrides?: unknown };

/**
 * Whose exceptions count in this workspace, with them. With roles per workspace (AUT-347, AUT-413) they live on the
 * membership, and the account's only count while the membership has none, the same rule as overridesIn.
 */
async function holdersIn(orgId: string, ids: string[]): Promise<Holder[]> {
  const hasAny = { $or: [{ 'permissionOverrides.granted.0': { $exists: true } }, { 'permissionOverrides.revoked.0': { $exists: true } }] };
  if (!env.workspaceRoles) {
    return (await User.find({ _id: { $in: ids }, isServiceAccount: { $ne: true }, ...hasAny }).select('name email permissionOverrides').lean()) as unknown as Holder[];
  }
  const members = await OrganizationMember.find({ organization: toOrgOid(orgId), status: 'active', user: { $in: ids } }).select('user permissionOverrides').lean();
  const users = await User.find({ _id: { $in: ids }, isServiceAccount: { $ne: true } }).select('name email permissionOverrides').lean();
  const own = new Map(members.map((m) => [String(m.user), m.permissionOverrides]));
  return users
    .map((u) => ({ _id: u._id, name: u.name, email: u.email, permissionOverrides: own.get(String(u._id)) ?? u.permissionOverrides }) as Holder)
    .filter((u) => currentExceptions(u.permissionOverrides as never, new Date(0)).length > 0);
}

/** Roles → Exceptions: every exception in force for the people of this workspace, those ending first on top. */
export async function listExceptions(ws: string | null | undefined, q: Record<string, unknown> = {}) {
  const orgId = requireWorkspaceId(ws);
  let ids = (await workspaceMembers(orgId)).map(String);
  if (q.userId) ids = ids.filter((id) => id === String(q.userId));
  const users = await holdersIn(orgId, ids);
  const now = new Date();
  const soon = now.getTime() + 14 * DAY;
  const search = String(q.permission ?? '').trim().toLowerCase();
  const rows = users
    .flatMap((u) => currentExceptions(u.permissionOverrides as never, now).map((e) => ({ user: { _id: String(u._id), name: u.name, email: u.email }, ...e, label: permissionLabel(e.permission), group: permissionGroup(e.permission) })))
    .filter((r) => !search || `${r.permission} ${r.label} ${r.group}`.toLowerCase().includes(search))
    .filter((r) => q.expiring !== '1' || endsAt(r) <= soon);
  const people = await User.find({ _id: { $in: rows.flatMap((r) => [r.grantedBy, r.reviewedBy]).filter(Boolean) } }).select('name').lean();
  const zone = await companyZone(orgId);
  const name = (id: unknown) => (id ? (people.find((p) => String(p._id) === String(id))?.name ?? null) : null);
  return rows
    .sort((a, b) => (endsAt(a) === endsAt(b) ? a.user.name.localeCompare(b.user.name) : endsAt(a) - endsAt(b)))
    .map(({ grantedBy, reviewedBy, ...r }) => ({ ...r, grantedAt: r.grantedAt ?? null, expiresAt: r.expiresAt ?? null, lastDay: lastDayOf(r.expiresAt, zone), reviewedAt: r.reviewedAt ?? null, grantedBy: name(grantedBy), reviewedBy: name(reviewedBy) }));
}

/** Review one exception: keep it (with a new reason or end date, if given) or take it away. */
export async function reviewException(ws: string | null | undefined, userId: string, input: Record<string, unknown>, actor: GrantActor) {
  const orgId = requireWorkspaceId(ws);
  if (input.action !== 'keep' && input.action !== 'remove') throw new ApiError(400, 'action must be keep or remove');
  const key = { permission: String(input.permission ?? ''), effect: input.effect as ExceptionEffect };
  const isMember = mongoose.isValidObjectId(userId) && (await workspaceMembers(orgId)).some((id) => String(id) === userId);
  const user = isMember ? await User.findById(userId).select('role roleId permissionOverrides updatedAt').lean() : null;
  // With roles per workspace (AUT-413), this workspace's membership holds them, as when they were granted.
  const membership = user && env.workspaceRoles ? await OrganizationMember.findOne({ organization: toOrgOid(orgId), user: userId, status: 'active' }).select('permissionOverrides updatedAt').lean() : null;
  const before = currentExceptions((membership?.permissionOverrides ?? user?.permissionOverrides) as never);
  const found = before.find((e) => sameException(e, key));
  if (!user || !found) throw new ApiError(404, 'Exception not found');

  assertNotSelf(actor, userId);
  assertCanManageAdmin(actor, user.role === 'admin', { targetUserId: userId });
  let kept: PermissionException | null = null;
  if (input.action === 'keep') {
    const reason = input.reason === undefined ? found.reason : String(input.reason ?? '').trim().slice(0, 500);
    if (!reason) throw new ApiError(400, 'A reason is required');
    const expiresAt = input.expiresAt === undefined ? (found.expiresAt ?? null) : await parseExpiry(input.expiresAt, orgId);
    kept = { ...found, reason, expiresAt, reviewedBy: new mongoose.Types.ObjectId(actor.id), reviewedAt: new Date() };
  }
  const after = before.flatMap((e) => (e === found ? (kept ? [kept] : []) : [e]));
  assertCanChangeExceptions(actor, userId, before, after);
  const saved = membership
    ? await OrganizationMember.updateOne({ _id: membership._id, updatedAt: membership.updatedAt }, { $set: { permissionOverrides: toOverrides(after) } })
    : await User.updateOne({ _id: user._id, updatedAt: user.updatedAt }, { $set: { permissionOverrides: toOverrides(after), permissions: await lastingPermissions(user, after) } });
  if (!saved.matchedCount) throw new ApiError(409, 'This person has just been changed; reload and try again');
  logAudit({ userId: actor.id, action: kept ? 'user.exception.review' : 'user.exception.remove', resourceType: 'user', resourceId: userId, meta: { before: forAudit(found), after: kept ? forAudit(kept) : null } });
  guardSoon(orgId, 'access_borrowed');
  return (await listExceptions(orgId, { userId })).find((e) => sameException(e, key)) ?? null;
}

/** Scheduled: clear away exceptions that have ended, and say so three days ahead. Returns how many were handled. */
export async function runPermissionExceptions(now = new Date()): Promise<number> {
  let count = 0;
  const ended = await User.find({ 'permissionOverrides.details': { $elemMatch: { expiresAt: { $ne: null, $lte: now } } } }).select('role roleId permissionOverrides updatedAt').lean();
  for (const user of ended) {
    const left = currentExceptions(user.permissionOverrides, now);
    const over = (user.permissionOverrides?.details ?? []).filter((e) => isOver(e, now));
    // Changed in the meantime: the next run picks it up. It already stopped counting.
    const done = await User.updateOne({ _id: user._id, updatedAt: user.updatedAt }, { $set: { permissionOverrides: toOverrides(left), permissions: await lastingPermissions(user, left) } });
    if (!done.modifiedCount) continue;
    for (const e of over) logAudit({ actorType: 'system', action: 'user.exception.expire', resourceType: 'user', resourceId: String(user._id), meta: forAudit(e) });
    count += over.length;
  }
  // Exceptions held on a workspace membership (roles per workspace, AUT-347/AUT-413) end the same way.
  const endedHere = await OrganizationMember.find({ 'permissionOverrides.details': { $elemMatch: { expiresAt: { $ne: null, $lte: now } } } }).select('user organization permissionOverrides updatedAt').lean();
  for (const m of endedHere) {
    const overrides = m.permissionOverrides as never;
    const left = currentExceptions(overrides, now);
    const over = ((m.permissionOverrides as { details?: PermissionException[] } | undefined)?.details ?? []).filter((e) => isOver(e, now));
    const done = await OrganizationMember.updateOne({ _id: m._id, updatedAt: m.updatedAt }, { $set: { permissionOverrides: toOverrides(left) } });
    if (!done.modifiedCount) continue;
    for (const e of over) logAudit({ actorType: 'system', action: 'user.exception.expire', resourceType: 'user', resourceId: String(m.user), meta: { ...forAudit(e), workspaceId: String(m.organization) } });
    count += over.length;
  }

  const until = new Date(now.getTime() + REMIND_DAYS * DAY);
  const soonFilter = { 'permissionOverrides.details': { $elemMatch: { expiresAt: { $gt: now, $lte: until } } } };
  const ending: Array<{ _id: unknown; name: string; permissionOverrides?: unknown; where: string }> = (
    await User.find({ enabled: { $ne: false }, ...soonFilter }).select('name permissionOverrides').lean()
  ).map((u) => ({ _id: u._id, name: u.name, permissionOverrides: u.permissionOverrides, where: '' }));
  // And those on a workspace membership (AUT-413), one reminder per workspace.
  for (const m of await OrganizationMember.find({ status: 'active', ...soonFilter }).select('user organization permissionOverrides').lean()) {
    const u = await User.findOne({ _id: m.user, enabled: { $ne: false } }).select('name').lean();
    if (u) ending.push({ _id: u._id, name: u.name, permissionOverrides: m.permissionOverrides, where: `:${m.organization}` });
  }
  for (const user of ending) {
    for (const e of currentExceptions(user.permissionOverrides as never, now)) {
      if (!e.expiresAt || new Date(e.expiresAt) > until) continue;
      const when = new Date(e.expiresAt);
      if (!(await claimReminder('permission_exception', `${user._id}${user.where}:${e.effect}:${e.permission}:${when.toISOString()}`))) continue;
      const label = permissionLabel(e.permission);
      const days = Math.max(1, Math.ceil((when.getTime() - now.getTime()) / DAY));
      const body = `Ends in ${days === 1 ? 'less than a day' : `${days} days`}. Reason: ${e.reason}`;
      const send = (userId: string, title: string, link: string) =>
        notifyUser({ userId, eventKey: 'access_exception_ending', title, body, link }).catch((err) => console.error('[exceptions] reminder failed', err));
      await send(String(user._id), e.effect === 'grant' ? `Your extra access ends soon: ${label}` : `A limit on your access ends soon: ${label}`, '/profile');
      if (e.grantedBy && String(e.grantedBy) !== String(user._id)) await send(String(e.grantedBy), `${user.name}'s exception ends soon: ${label}`, '/roles/exceptions');
      count++;
    }
  }
  return count;
}
