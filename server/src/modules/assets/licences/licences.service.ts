/**
 * Software licence lifecycle (AUT-213).
 *
 * - Seats: given and taken back here, so the seat count always matches who holds one, and each seat remembers whether a
 *   rule or a person gave it and when it was last used.
 * - Entitlement rules: team, department, designation, level or role → a licence. A new joiner gets their seats when
 *   their account is linked at hire, a job change adds the seats the new job brings and takes back seats a rule gave for
 *   the old one, and seats go back to the pool when someone's access closes at exit. A rule set to "task" asks IT instead.
 * - Usage: the last use per seat, reported by a vendor's API or a script; seats unused for the licence's reclaim period
 *   are suggested for reclaim, and the holder is warned a week before the seat is taken back.
 * - Renewal: the owner is asked to renew, reduce or cancel before the renewal date, with what is used and what reducing
 *   would save. Changes whose yearly cost change is above the workspace threshold go through approval, and a renewal
 *   can raise a draft purchase order.
 * - Compliance: seats bought, held and installed, over- and under-licensed products, and yearly cost per team.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../../utils/ApiError';
import { escapeRegex } from '../../../utils/safeUrl';
import { requireWorkspaceId, toOrgOid } from '../../crm/crmWorkspace';
import { logAudit } from '../../auditLogs/logAudit';
import { notifyUser } from '../../notifications/notificationDispatch.service';
import { usersWithPermission } from '../../auth/usersWithPermission';
import { TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';
import { cancelForRecord, isApprovalChainEnabled, submitForApproval } from '../../approvals/approvals.service';
import type { IApprovalPolicyStep } from '../../approvals/approval.models';
import { User } from '../../auth/user.model';
import { HrmsEmployee } from '../../hrms/models/hrmsEmployee.model';
import { ResourceTeam } from '../../resources/models/resourceTeam.model';
import { Asset } from '../models/asset.model';
import { AssetLicense } from '../models/assetLicense.model';
import { AssetLifecycleSettings } from '../lifecycle/lifecycle.models';
import { installedCount } from '../discovery/discoveryMath';
import { LicenseEntitlementRule, LicenseRenewalDecision, RENEWAL_CHOICES, type RenewalChoice } from './licences.models';
import { choiceChange, nextRenewal, reclaimable, renewalSnapshot, ruleMatches, seatYearCost, type Person } from './licencesMath';

type Ws = string | null | undefined;
type Oid = mongoose.Types.ObjectId;
const L = TASK_FLOW_PERMISSIONS.TASKFLOW.ASSETS.LICENSE;
const DAY = 86_400_000;
/** How long a holder is warned before an unused seat is taken back. */
export const RECLAIM_NOTICE_DAYS = 7;
const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v));
const isId = (v: unknown) => typeof v === 'string' && mongoose.isValidObjectId(v);
const round2 = (n: number) => Math.round(n * 100) / 100;
const tell = (userId: unknown, title: string, body: string, link: string) =>
  void notifyUser({ userId: String(userId), eventKey: 'asset_lifecycle', title, body, link }).catch(() => undefined);
const licenceManagers = (orgId: string) => usersWithPermission(L.MANAGE, orgId).catch(() => [] as string[]);

async function loadLicence(orgOid: Oid, id: string) {
  const lic = isId(id) ? await AssetLicense.findOne({ _id: id, taskflowOrganizationId: orgOid }) : null;
  if (!lic) throw new ApiError(404, 'Licence not found');
  return lic;
}

// ── Seats ───────────────────────────────────────────────────────────────────

/** Give someone a seat. Refused when every seat is taken; giving a seat twice changes nothing. */
/**
 * The one way to give a seat (AUT-336): Licenses → Seats and Licence management both come here, so `seats[]` (how and
 * when) and the seat history are always written together.
 */
export async function assignSeat(orgOid: Oid, licenseId: Oid | string, userId: Oid | string, by: { actorId?: string; source: 'manual' | 'rule'; ruleId?: Oid; note?: string }) {
  const lic = await AssetLicense.findOne({ _id: licenseId, taskflowOrganizationId: orgOid }).select('name seatsTotal assignedUserIds status').lean();
  if (!lic) throw new ApiError(404, 'Licence not found');
  if (lic.status !== 'active') throw new ApiError(409, `${lic.name} is ${lic.status}`);
  if (lic.assignedUserIds.some((u) => String(u) === String(userId))) return { assigned: false, already: true };
  // Claimed in one step against the seat count, so two assignments at once can't take the last seat twice.
  const won = await AssetLicense.updateOne(
    { _id: lic._id, assignedUserIds: { $ne: oid(userId) }, $expr: { $lt: [{ $size: '$assignedUserIds' }, '$seatsTotal'] } },
    {
      $push: {
        assignedUserIds: oid(userId),
        seats: { userId: oid(userId), assignedAt: new Date(), source: by.source, ...(by.ruleId ? { ruleId: by.ruleId } : {}) },
        seatHistory: { action: 'assigned', userId: oid(userId), at: new Date(), ...(by.actorId && mongoose.isValidObjectId(by.actorId) ? { by: oid(by.actorId) } : {}), ...(by.note ? { note: by.note } : by.source === 'rule' ? { note: 'By a licence rule' } : {}) },
      },
      $inc: { seatsUsed: 1 },
    }
  );
  if (!won.modifiedCount) throw new ApiError(409, `Every seat of ${lic.name} is taken`);
  logAudit({ userId: by.actorId, ...(by.actorId ? {} : { actorType: 'system' as const, actorLabel: 'Licence rules' }), action: 'assets.licence.seat_assign', resourceType: 'asset_license', resourceId: String(lic._id), meta: { workspaceId: String(orgOid), to: String(userId), source: by.source } });
  return { assigned: true, already: false };
}

/** Take a seat back into the pool. */
export async function releaseSeat(orgOid: Oid, licenseId: Oid | string, userId: Oid | string, by: { actorId?: string; reason: string; note?: string }) {
  const res = await AssetLicense.updateOne(
    { _id: licenseId, taskflowOrganizationId: orgOid, assignedUserIds: oid(userId) },
    {
      $pull: { assignedUserIds: oid(userId), seats: { userId: oid(userId) } },
      $inc: { seatsUsed: -1 },
      $push: { seatHistory: { action: 'released', userId: oid(userId), at: new Date(), ...(by.actorId && mongoose.isValidObjectId(by.actorId) ? { by: oid(by.actorId) } : {}), note: by.note || by.reason } },
    }
  );
  if (res.modifiedCount) {
    await AssetLicense.updateOne({ _id: licenseId, seatsUsed: { $lt: 0 } }, { $set: { seatsUsed: 0 } });
    logAudit({ userId: by.actorId, ...(by.actorId ? {} : { actorType: 'system' as const, actorLabel: 'Licence rules' }), action: 'assets.licence.seat_release', resourceType: 'asset_license', resourceId: String(licenseId), meta: { workspaceId: String(orgOid), from: String(userId), reason: by.reason } });
  }
  return res.modifiedCount > 0;
}

/** Everyone's seats on one licence, with how they got them and when they last used them. */
export async function seatHolders(ws: Ws, licenseId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const lic = await loadLicence(orgOid, licenseId);
  const users = await User.find({ _id: { $in: lic.assignedUserIds } }).select('name email').lean();
  const devices = lic.softwareMatch ? await installedByUser(orgOid, lic.softwareMatch, lic.assignedUserIds) : null;
  return {
    licence: { _id: String(lic._id), name: lic.name, seatsTotal: lic.seatsTotal, softwareMatch: lic.softwareMatch ?? null, reclaimAfterDays: lic.reclaimAfterDays ?? 60 },
    seats: lic.assignedUserIds.map((u) => {
      const s = lic.seats?.find((x) => String(x.userId) === String(u));
      const user = users.find((x) => String(x._id) === String(u));
      return {
        userId: String(u),
        name: user?.name ?? 'Unknown',
        email: user?.email,
        source: s?.source ?? 'manual',
        assignedAt: s?.assignedAt ?? null,
        lastUsedAt: s?.lastUsedAt ?? null,
        usageSource: s?.usageSource ?? null,
        warnedAt: s?.warnedAt ?? null,
        installed: devices ? devices.has(String(u)) : null,
      };
    }),
  };
}

/** Who has the licence's software installed on a device assigned to them, from discovery (AUT-210). */
async function installedByUser(orgOid: Oid, match: string, userIds: Oid[]): Promise<Set<string>> {
  const re = new RegExp(escapeRegex(match), 'i');
  const devices = await Asset.find({ taskflowOrganizationId: orgOid, assignedUserId: { $in: userIds }, status: { $nin: ['retired', 'disposed'] }, 'discovered.software.name': re }).select('assignedUserId').lean();
  return new Set(devices.map((d) => String(d.assignedUserId)));
}

export async function giveSeat(ws: Ws, licenseId: string, userIdRaw: unknown, actorId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  if (!isId(userIdRaw)) throw new ApiError(400, 'Choose who gets the seat');
  await assignSeat(orgOid, licenseId, String(userIdRaw), { actorId, source: 'manual' });
  return seatHolders(ws, licenseId);
}

export async function takeSeat(ws: Ws, licenseId: string, userIdRaw: unknown, actorId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  if (!isId(userIdRaw)) throw new ApiError(400, 'Choose whose seat');
  if (!(await releaseSeat(orgOid, licenseId, String(userIdRaw), { actorId, reason: 'Taken back by hand' }))) throw new ApiError(404, 'That person has no seat');
  return seatHolders(ws, licenseId);
}

// ── Entitlement rules ───────────────────────────────────────────────────────

export async function listRules(ws: Ws, licenseId?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid };
  if (licenseId) filter.licenseId = isId(licenseId) ? oid(licenseId) : null;
  return LicenseEntitlementRule.find(filter).populate('licenseId', 'name').populate('teamIds', 'name').sort({ createdAt: -1 }).lean();
}

const strings = (v: unknown, label: string) => {
  if (v === undefined) return undefined;
  if (!Array.isArray(v)) throw new ApiError(400, `${label} must be a list`);
  return [...new Set(v.map((x) => String(x).trim()).filter(Boolean))].slice(0, 50);
};

export async function saveRule(ws: Ws, input: Record<string, unknown>, actorId: string, id?: string) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const rule = id ? (isId(id) ? await LicenseEntitlementRule.findOne({ _id: id, taskflowOrganizationId: orgOid }) : null) : new LicenseEntitlementRule({ taskflowOrganizationId: orgOid, createdBy: oid(actorId) });
  if (!rule) throw new ApiError(404, 'Rule not found');
  if (!id || input.licenseId !== undefined) {
    const lic = await loadLicence(orgOid, String(input.licenseId ?? ''));
    rule.licenseId = lic._id as Oid;
  }
  if (!id || input.name !== undefined) rule.name = String(input.name ?? '').trim().slice(0, 200) || 'Entitlement';
  const teamIds = strings(input.teamIds, 'Teams');
  if (teamIds) {
    if (teamIds.some((t) => !mongoose.isValidObjectId(t))) throw new ApiError(400, 'A team is not valid');
    const found = await ResourceTeam.countDocuments({ taskflowOrganizationId: orgOid, _id: { $in: teamIds } });
    if (found !== teamIds.length) throw new ApiError(400, 'A team is not in this workspace');
    rule.teamIds = teamIds.map(oid);
  }
  const roleIds = strings(input.roleIds, 'Roles');
  if (roleIds) {
    if (roleIds.some((t) => !mongoose.isValidObjectId(t))) throw new ApiError(400, 'A role is not valid');
    rule.roleIds = roleIds.map(oid);
  }
  for (const key of ['departments', 'designations', 'levels'] as const) {
    const v = strings(input[key], key);
    if (v) rule[key] = v;
  }
  if (input.action !== undefined) {
    if (input.action !== 'assign' && input.action !== 'task') throw new ApiError(400, 'Action must be assign or task');
    rule.action = input.action;
  }
  if (input.active !== undefined) rule.active = input.active !== false;
  if (!rule.teamIds.length && !rule.departments.length && !rule.designations.length && !rule.levels.length && !rule.roleIds.length) {
    throw new ApiError(400, 'Give the rule at least one team, department, designation, level or role');
  }
  await rule.save();
  logAudit({ userId: actorId, action: id ? 'assets.licence.rule_update' : 'assets.licence.rule_create', resourceType: 'license_rule', resourceId: String(rule._id), meta: { workspaceId: orgId, licenseId: String(rule.licenseId), action: rule.action } });
  return rule.toObject();
}

export async function deleteRule(ws: Ws, id: string, actorId: string) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const res = isId(id) ? await LicenseEntitlementRule.deleteOne({ _id: id, taskflowOrganizationId: orgOid }) : { deletedCount: 0 };
  if (!res.deletedCount) throw new ApiError(404, 'Rule not found');
  logAudit({ userId: actorId, action: 'assets.licence.rule_delete', resourceType: 'license_rule', resourceId: id, meta: { workspaceId: orgId } });
  return { deleted: true };
}

async function personOf(orgOid: Oid, employeeId: Oid | string): Promise<{ userId: Oid; name: string; person: Person } | null> {
  const e = await HrmsEmployee.findOne({ _id: employeeId, taskflowOrganizationId: orgOid }).select('userId name department designation level status').lean();
  if (!e?.userId || e.status === 'terminated') return null;
  const [user, teams] = await Promise.all([
    User.findById(e.userId).select('roleId enabled').lean(),
    ResourceTeam.find({ taskflowOrganizationId: orgOid, memberIds: e.userId }).select('_id').lean(),
  ]);
  if (!user || user.enabled === false) return null;
  return {
    userId: e.userId as Oid,
    name: e.name,
    person: { teamIds: teams.map((t) => String(t._id)), department: e.department, designation: e.designation, level: e.level, roleId: user.roleId ? String(user.roleId) : null },
  };
}

/**
 * Bring one employee's seats in line with the rules: seats their job now brings are given (or asked for), and seats a
 * rule gave that no rule brings any more are taken back. Seats given by hand are never taken back here.
 */
export async function syncEmployeeSeats(orgOid: Oid, employeeId: Oid | string, reason: string, actorId?: string) {
  const who = await personOf(orgOid, employeeId);
  if (!who) return { given: 0, asked: 0, taken: 0 };
  const rules = await LicenseEntitlementRule.find({ taskflowOrganizationId: orgOid, active: true }).lean();
  const matching = rules.filter((r) => ruleMatches({ teamIds: r.teamIds.map(String), departments: r.departments, designations: r.designations, levels: r.levels, roleIds: r.roleIds.map(String) }, who.person));
  let given = 0;
  let asked = 0;
  let taken = 0;
  for (const r of matching) {
    const lic = await AssetLicense.findOne({ _id: r.licenseId, taskflowOrganizationId: orgOid, status: 'active' }).select('name assignedUserIds ownerUserId').lean();
    if (!lic || lic.assignedUserIds.some((u) => String(u) === String(who.userId))) continue;
    if (r.action === 'assign') {
      try {
        if ((await assignSeat(orgOid, lic._id as Oid, who.userId, { actorId, source: 'rule', ruleId: r._id })).assigned) {
          given++;
          tell(who.userId, `You have a seat on ${lic.name}`, reason, '/me?tab=assets');
          continue;
        }
      } catch {
        // No free seat: ask IT instead, below.
      }
    }
    asked++;
    const askWho = lic.ownerUserId ? [String(lic.ownerUserId)] : await licenceManagers(String(orgOid));
    for (const u of askWho) tell(u, `Give ${who.name} a seat on ${lic.name}`, `${reason}. ${r.action === 'assign' ? 'Every seat is taken.' : `Rule: ${r.name}.`}`, `/assets/licence-management?licence=${lic._id}`);
  }
  // Seats a rule gave that no rule brings any more.
  const held = await AssetLicense.find({ taskflowOrganizationId: orgOid, 'seats.userId': who.userId, 'seats.source': 'rule' }).select('name seats').lean();
  for (const lic of held) {
    const seat = lic.seats?.find((s) => String(s.userId) === String(who.userId) && s.source === 'rule');
    if (!seat) continue;
    if (matching.some((r) => String(r.licenseId) === String(lic._id))) continue;
    if (await releaseSeat(orgOid, lic._id as Oid, who.userId, { actorId, reason: `${reason}: no rule gives this seat any more` })) {
      taken++;
      tell(who.userId, `Your seat on ${lic.name} was taken back`, `${reason}. Ask IT if you still need it.`, '/me?tab=assets');
    }
  }
  return { given, asked, taken };
}

/** After someone's access closes at exit, every seat they hold goes back to the pool. */
export async function releaseAllSeats(orgOid: Oid, userId: Oid | string, reason: string) {
  const held = await AssetLicense.find({ taskflowOrganizationId: orgOid, assignedUserIds: oid(userId) }).select('_id').lean();
  let n = 0;
  for (const l of held) if (await releaseSeat(orgOid, l._id as Oid, userId, { reason })) n++;
  return n;
}

/** Run every rule over every current employee (after making a rule, say). */
export async function applyRulesToEveryone(ws: Ws, actorId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const emps = await HrmsEmployee.find({ taskflowOrganizationId: orgOid, status: { $ne: 'terminated' }, userId: { $ne: null } }).select('_id').limit(5000).lean();
  const total = { given: 0, asked: 0, taken: 0 };
  for (const e of emps) {
    const r = await syncEmployeeSeats(orgOid, e._id as Oid, 'Licence rules were applied', actorId);
    total.given += r.given;
    total.asked += r.asked;
    total.taken += r.taken;
  }
  return total;
}

// ── Usage and reclaim ───────────────────────────────────────────────────────

/**
 * Last use per person, as a vendor's API or a script reports it: `[{ userId or email, lastUsedAt }]`. Only people who
 * hold a seat are updated; others are listed back as not holding one.
 */
export async function recordUsage(ws: Ws, licenseId: string, input: unknown, source: unknown, actorId: string) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const lic = await loadLicence(orgOid, licenseId);
  if (!Array.isArray(input) || input.length > 5000) throw new ApiError(400, 'Send usage as a list of up to 5000 { userId or email, lastUsedAt }');
  const emails = input.map((r) => String((r as { email?: unknown }).email ?? '').toLowerCase().trim()).filter(Boolean);
  const byEmail = new Map((await User.find({ email: { $in: emails } }).select('email').lean()).map((u) => [String(u.email).toLowerCase(), String(u._id)]));
  let updated = 0;
  const notHolding: string[] = [];
  for (const raw of input as Array<{ userId?: unknown; email?: unknown; lastUsedAt?: unknown }>) {
    const userId = isId(raw.userId) ? String(raw.userId) : byEmail.get(String(raw.email ?? '').toLowerCase().trim());
    const at = new Date(String(raw.lastUsedAt ?? ''));
    if (!userId || Number.isNaN(at.getTime())) continue;
    if (!lic.assignedUserIds.some((u) => String(u) === userId)) {
      notHolding.push(String(raw.email ?? raw.userId));
      continue;
    }
    // Seats given before seat details were kept get their record now.
    if (!lic.seats?.some((s) => String(s.userId) === userId)) lic.seats = [...(lic.seats ?? []), { userId: oid(userId), assignedAt: lic.updatedAt ?? new Date(), source: 'manual' }];
    const seat = lic.seats!.find((s) => String(s.userId) === userId)!;
    if (!seat.lastUsedAt || new Date(seat.lastUsedAt) < at) {
      seat.lastUsedAt = at;
      seat.usageSource = String(source ?? 'api').slice(0, 50);
      seat.warnedAt = undefined; // used again: any reclaim warning no longer applies
      updated++;
    }
  }
  lic.markModified('seats');
  await lic.save();
  logAudit({ userId: actorId, action: 'assets.licence.usage', resourceType: 'asset_license', resourceId: licenseId, meta: { workspaceId: orgId, updated, notHolding: notHolding.length } });
  return { updated, notHolding };
}

/** Seats suggested for reclaim across licences, with whether the holder has been warned. */
export async function reclaimSuggestions(ws: Ws, now = new Date()) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const lics = await AssetLicense.find({ taskflowOrganizationId: orgOid, status: 'active', 'assignedUserIds.0': { $exists: true } }).lean();
  const out = [];
  for (const lic of lics) {
    const installed = lic.softwareMatch ? await installedByUser(orgOid, lic.softwareMatch, lic.assignedUserIds) : null;
    const users = await User.find({ _id: { $in: lic.assignedUserIds } }).select('name').lean();
    for (const u of lic.assignedUserIds) {
      const seat = lic.seats?.find((s) => String(s.userId) === String(u)) ?? { assignedAt: lic.createdAt, lastUsedAt: undefined, warnedAt: undefined };
      const r = reclaimable({ assignedAt: seat.assignedAt, lastUsedAt: seat.lastUsedAt }, lic.reclaimAfterDays ?? 60, now, installed ? installed.has(String(u)) : null);
      if (!r.reclaim) continue;
      const warnedAt = seat.warnedAt ?? null;
      out.push({
        licenseId: String(lic._id),
        licence: lic.name,
        userId: String(u),
        name: users.find((x) => String(x._id) === String(u))?.name ?? 'Unknown',
        reason: r.reason,
        lastUsedAt: seat.lastUsedAt ?? null,
        warnedAt,
        canReclaimFrom: warnedAt ? new Date(new Date(warnedAt).getTime() + RECLAIM_NOTICE_DAYS * DAY) : null,
        yearlySaving: seatYearCost(lic),
        currency: lic.currency,
      });
    }
  }
  return out;
}

/** Tell the holder their unused seat will be taken back in a week unless they use it. */
export async function warnReclaim(ws: Ws, licenseId: string, userIdRaw: unknown, actorId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const lic = await loadLicence(orgOid, licenseId);
  if (!isId(userIdRaw) || !lic.assignedUserIds.some((u) => String(u) === String(userIdRaw))) throw new ApiError(404, 'That person has no seat');
  const userId = String(userIdRaw);
  if (!lic.seats?.some((s) => String(s.userId) === userId)) lic.seats = [...(lic.seats ?? []), { userId: oid(userId), assignedAt: lic.createdAt, source: 'manual' }];
  lic.seats!.find((s) => String(s.userId) === userId)!.warnedAt = new Date();
  lic.markModified('seats');
  await lic.save();
  tell(userId, `Your seat on ${lic.name} will be taken back in ${RECLAIM_NOTICE_DAYS} days`, 'It has not been used for a while. Use it, or tell IT if you still need it, to keep it.', '/me?tab=assets');
  logAudit({ userId: actorId, action: 'assets.licence.reclaim_warn', resourceType: 'asset_license', resourceId: licenseId, meta: { workspaceId: String(orgOid), holder: userId } });
  return { warned: true };
}

/** Take the seat back, once the holder was warned at least a week ago and has not used it since. */
export async function reclaimSeat(ws: Ws, licenseId: string, userIdRaw: unknown, actorId: string, now = new Date()) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const lic = await loadLicence(orgOid, licenseId);
  const seat = lic.seats?.find((s) => String(s.userId) === String(userIdRaw));
  if (!seat?.warnedAt) throw new ApiError(409, 'Warn the person first; they get a week to say they still need it');
  if (now.getTime() - new Date(seat.warnedAt).getTime() < RECLAIM_NOTICE_DAYS * DAY) throw new ApiError(409, `The holder was warned on ${new Date(seat.warnedAt).toISOString().slice(0, 10)}; they have until a week after that`);
  await releaseSeat(orgOid, lic._id as Oid, String(userIdRaw), { actorId, reason: 'Reclaimed: not used' });
  tell(userIdRaw, `Your seat on ${lic.name} was taken back`, 'It was not used. Ask IT if you need it again.', '/me?tab=assets');
  return { reclaimed: true };
}

// ── Renewal decisions ───────────────────────────────────────────────────────

async function snapshotFor(orgOid: Oid, lic: { _id: unknown; seatsTotal: number; seatCost?: number; billingPeriod?: string; currency?: string; assignedUserIds: Oid[]; softwareMatch?: string }) {
  let installed: number | null = null;
  if (lic.softwareMatch) {
    const re = new RegExp(escapeRegex(lic.softwareMatch), 'i');
    const devices = await Asset.find({ taskflowOrganizationId: orgOid, status: { $nin: ['retired', 'disposed'] }, 'discovered.software.name': re }).select('discovered.software').limit(5000).lean();
    installed = installedCount(lic.softwareMatch, devices.map((d) => ({ software: d.discovered?.software ?? [] })));
  }
  return renewalSnapshot(lic, lic.assignedUserIds.length, installed);
}

/**
 * Six-hourly. Licences renewing within their decision lead time get a decision for the owner (or licence managers),
 * once per renewal date; licences whose cancellation date has come are cancelled and their seats freed.
 */
export async function openRenewalDecisions(now = new Date()): Promise<number> {
  const lics = await AssetLicense.find({ status: 'active', renewalDate: { $gte: now, $lte: new Date(now.getTime() + 400 * DAY) } }).limit(2000).lean();
  let opened = 0;
  for (const lic of lics) {
    const lead = (lic.decisionLeadDays ?? 30) * DAY;
    if (new Date(lic.renewalDate!).getTime() - now.getTime() > lead) continue;
    if (lic.cancelAt) continue;
    // Once per renewal date. The unique index is the backstop for two runs at once; this check doesn't wait on it.
    if (await LicenseRenewalDecision.exists({ licenseId: lic._id, renewalDate: lic.renewalDate })) continue;
    try {
      const d = await LicenseRenewalDecision.create({ taskflowOrganizationId: lic.taskflowOrganizationId, licenseId: lic._id, renewalDate: lic.renewalDate, snapshot: await snapshotFor(lic.taskflowOrganizationId as Oid, lic) });
      opened++;
      const who = lic.ownerUserId ? [String(lic.ownerUserId)] : await licenceManagers(String(lic.taskflowOrganizationId));
      const s = d.snapshot;
      for (const u of who) {
        tell(u, `Renew, reduce or cancel ${lic.name}? It renews on ${new Date(lic.renewalDate!).toISOString().slice(0, 10)}`, `${s.utilisationPercent}% of ${s.seatsTotal} seats used${s.suggestedSaving > 0 ? `; reducing to ${s.suggestedSeats} saves ${s.suggestedSaving} ${s.currency} a year` : ''}.`, `/assets/licence-management?decision=${d._id}`);
      }
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) console.error('[licences] decision', String(lic._id), err);
    }
  }
  // Cancellations that have come due.
  const ending = await AssetLicense.find({ status: 'active', cancelAt: { $lte: now } }).select('taskflowOrganizationId assignedUserIds name').limit(500).lean();
  for (const lic of ending) {
    for (const u of lic.assignedUserIds) await releaseSeat(lic.taskflowOrganizationId as Oid, lic._id as Oid, u, { reason: 'Licence cancelled at renewal' });
    await AssetLicense.updateOne({ _id: lic._id }, { $set: { status: 'cancelled' } });
  }
  return opened + ending.length;
}

export async function listDecisions(ws: Ws, query: { status?: string } = {}) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid };
  if (query.status) filter.status = { $in: String(query.status).split(',') };
  return LicenseRenewalDecision.find(filter).populate('licenseId', 'name vendor seatsTotal seatCost billingPeriod currency ownerUserId vendorAccountId').populate('decidedBy', 'name').populate('approvedBy', 'name').sort({ renewalDate: 1 }).limit(500).lean();
}

/** Open a decision now, without waiting for the lead time (for a licence renewing soon, say). */
export async function openDecisionNow(ws: Ws, licenseId: string, actorId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const lic = await loadLicence(orgOid, licenseId);
  if (!lic.renewalDate) throw new ApiError(400, `${lic.name} has no renewal date`);
  try {
    const d = await LicenseRenewalDecision.create({ taskflowOrganizationId: orgOid, licenseId: lic._id, renewalDate: lic.renewalDate, snapshot: await snapshotFor(orgOid, lic) });
    logAudit({ userId: actorId, action: 'assets.licence.decision_open', resourceType: 'asset_license', resourceId: licenseId, meta: { workspaceId: String(orgOid) } });
    return d.toObject();
  } catch (err) {
    if ((err as { code?: number }).code === 11000) throw new ApiError(409, `A decision for ${lic.name}'s renewal on ${lic.renewalDate.toISOString().slice(0, 10)} already exists`);
    throw err;
  }
}

async function approvalThreshold(orgOid: Oid): Promise<number | null> {
  const s = await AssetLifecycleSettings.findOne({ taskflowOrganizationId: orgOid }).select('licenceApprovalAbove').lean();
  const v = (s as { licenceApprovalAbove?: number | null } | null)?.licenceApprovalAbove;
  return typeof v === 'number' && v >= 0 ? v : null;
}

/**
 * The owner decides: renew as is, reduce to a number of seats, or cancel. Above the workspace's approval threshold
 * (yearly cost change, either way) the decision waits for approval; otherwise it applies at once.
 */
export async function decide(ws: Ws, id: string, input: Record<string, unknown>, actorId: string) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const d = isId(id) ? await LicenseRenewalDecision.findOne({ _id: id, taskflowOrganizationId: orgOid }) : null;
  if (!d) throw new ApiError(404, 'Decision not found');
  if (d.status !== 'open' && d.status !== 'rejected') throw new ApiError(409, `This renewal is already ${d.status.replace('_', ' ')}`);
  const lic = await loadLicence(orgOid, String(d.licenseId));
  const choice = String(input.choice ?? '') as RenewalChoice;
  if (!RENEWAL_CHOICES.includes(choice)) throw new ApiError(400, `Choose ${RENEWAL_CHOICES.join(', ')}`);
  let newSeats: number | undefined;
  if (choice === 'reduce') {
    newSeats = Number(input.newSeats);
    if (!Number.isInteger(newSeats) || newSeats < 1) throw new ApiError(400, 'Give the number of seats to keep');
    if (newSeats >= lic.seatsTotal) throw new ApiError(400, `Reducing means fewer than ${lic.seatsTotal} seats; choose renew to keep them`);
    if (newSeats < lic.assignedUserIds.length) throw new ApiError(409, `${lic.assignedUserIds.length} people hold seats; reclaim seats before reducing to ${newSeats}`);
  }
  d.choice = choice;
  d.newSeats = newSeats;
  d.annualChange = choiceChange(lic, choice, newSeats);
  d.note = String(input.note ?? '').trim().slice(0, 2000) || undefined;
  d.decidedBy = oid(actorId);
  d.decidedAt = new Date();
  d.rejectionNote = undefined;
  const threshold = await approvalThreshold(orgOid);
  const needsApproval = threshold !== null && Math.abs(d.annualChange) > threshold;
  d.status = needsApproval ? 'pending_approval' : 'decided';
  await d.save();
  logAudit({ userId: actorId, action: 'assets.licence.decision', resourceType: 'asset_license', resourceId: String(lic._id), meta: { workspaceId: orgId, choice, newSeats, annualChange: d.annualChange, needsApproval } });
  if (needsApproval) {
    try {
      const chain = await isApprovalChainEnabled(orgId, 'license_renewal');
      await submitForApproval(orgId, 'license_renewal', String(d._id), actorId, { source: chain ? 'chain' : 'built_in', amount: Math.abs(d.annualChange) });
    } catch (err) {
      await LicenseRenewalDecision.updateOne({ _id: d._id }, { $set: { status: 'open' } });
      throw err;
    }
  } else await applyDecision(orgId, String(d._id), actorId, { raisePo: input.raisePo === true, vendorAccountId: input.vendorAccountId });
  return (await listDecisions(ws)).find((x) => String(x._id) === String(d._id));
}

export async function builtInDecisionSteps(): Promise<IApprovalPolicyStep[]> {
  return [{ name: 'Licence manager', kind: 'permission', permission: L.MANAGE }];
}

export async function decisionInfo(orgId: string, id: string) {
  const d = isId(id) ? await LicenseRenewalDecision.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) }).populate('licenseId', 'name currency').lean() : null;
  if (!d) return null;
  const lic = d.licenseId as unknown as { name: string; currency?: string };
  const what = d.choice === 'reduce' ? `reduce to ${d.newSeats} seats` : d.choice;
  return {
    title: `${lic?.name ?? 'Licence'}: ${what} at renewal (${d.annualChange ?? 0} ${lic?.currency ?? ''} a year)`,
    amount: Math.abs(d.annualChange ?? 0),
    currency: lic?.currency,
    requesterUserId: d.decidedBy ? String(d.decidedBy) : null,
    link: `/assets/licence-management?decision=${d._id}`,
  };
}

/** Approved in the approval chain, or rejected there. */
export async function applyApprovalOutcome(orgId: string, id: string, outcome: 'approved' | 'rejected' | 'cancelled', userId: string, note?: string) {
  const orgOid = toOrgOid(orgId);
  if (outcome === 'approved') {
    const won = await LicenseRenewalDecision.updateOne({ _id: id, taskflowOrganizationId: orgOid, status: 'pending_approval' }, { $set: { status: 'decided', approvedBy: oid(userId) } });
    if (won.modifiedCount) await applyDecision(orgId, id, userId, {});
    return;
  }
  const d = await LicenseRenewalDecision.findOneAndUpdate({ _id: id, taskflowOrganizationId: orgOid, status: 'pending_approval' }, { $set: { status: outcome === 'rejected' ? 'rejected' : 'open', ...(note ? { rejectionNote: note.slice(0, 1000) } : {}) } }, { new: true }).lean();
  if (d?.decidedBy && outcome === 'rejected') tell(d.decidedBy, 'Your licence renewal decision was rejected', note ?? '', `/assets/licence-management?decision=${id}`);
}

/** Carry the decision out on the licence; a renewal can raise a draft purchase order for the next term. */
async function applyDecision(orgId: string, id: string, actorId: string, opts: { raisePo?: boolean; vendorAccountId?: unknown }) {
  const orgOid = toOrgOid(orgId);
  const d = await LicenseRenewalDecision.findOne({ _id: id, taskflowOrganizationId: orgOid, status: 'decided', appliedAt: null });
  if (!d) return;
  const lic = await AssetLicense.findById(d.licenseId);
  if (!lic) return;
  if (d.choice === 'cancel') lic.cancelAt = d.renewalDate;
  else {
    if (d.choice === 'reduce' && d.newSeats) {
      if (d.newSeats < lic.assignedUserIds.length) throw new ApiError(409, `${lic.assignedUserIds.length} people hold seats now; reclaim seats before reducing to ${d.newSeats}`);
      lic.seatsTotal = d.newSeats;
    }
    lic.renewalDate = nextRenewal(d.renewalDate, lic.billingPeriod);
  }
  await lic.save();
  d.appliedAt = new Date();
  const vendor = opts.vendorAccountId ?? lic.vendorAccountId;
  if (opts.raisePo && d.choice !== 'cancel') {
    if (!vendor) throw new ApiError(400, 'Choose the vendor for the purchase order');
    const { createPurchaseOrder } = await import('../../procurement/procurement.service');
    const terms = lic.billingPeriod === 'monthly' ? 12 : 1;
    const po = await createPurchaseOrder(
      orgId,
      {
        vendorAccountId: String(vendor),
        title: `${lic.name} renewal`,
        category: 'software',
        status: 'draft',
        currency: lic.currency,
        // A renewal keeps the licence it renews: receiving it makes no new licence.
        lines: [{ description: `${lic.name}: ${lic.seatsTotal} seats, ${terms === 12 ? '12 months' : '1 year'}`, quantity: lic.seatsTotal, unitPrice: round2((lic.seatCost ?? 0) * terms), provision: 'none' }],
        notes: `Renewal decided ${d.decidedAt?.toISOString().slice(0, 10)}`,
      },
      actorId
    );
    d.purchaseOrderId = (po as { _id: Oid })._id;
  }
  await d.save();
  logAudit({ userId: actorId, action: 'assets.licence.decision_applied', resourceType: 'asset_license', resourceId: String(lic._id), meta: { workspaceId: orgId, choice: d.choice, newSeats: d.newSeats, renewalDate: lic.renewalDate, cancelAt: lic.cancelAt } });
}

/** Withdraw a decision waiting for approval, to decide again. */
export async function reopenDecision(ws: Ws, id: string, actorId: string) {
  const orgId = requireWorkspaceId(ws);
  const d = isId(id) ? await LicenseRenewalDecision.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) }) : null;
  if (!d) throw new ApiError(404, 'Decision not found');
  if (d.status !== 'pending_approval') throw new ApiError(409, 'Only a decision waiting for approval can be taken back');
  await cancelForRecord(orgId, 'license_renewal', id, actorId, 'Decision taken back');
  d.status = 'open';
  await d.save();
  return d.toObject();
}

// ── Compliance ──────────────────────────────────────────────────────────────

/**
 * Per licence: seats bought, held and installed, and whether it is over-licensed (paying for seats nobody holds or
 * installs) or under-licensed (more held or installed than bought). Per team: what its members' seats cost a year.
 */
export async function compliance(ws: Ws) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const [lics, teams] = await Promise.all([
    AssetLicense.find({ taskflowOrganizationId: orgOid, status: 'active' }).lean(),
    ResourceTeam.find({ taskflowOrganizationId: orgOid }).select('name memberIds').lean(),
  ]);
  const products = [];
  for (const l of lics) {
    const s = await snapshotFor(orgOid, l);
    const inUse = Math.max(s.assigned, s.installed ?? 0);
    products.push({
      _id: String(l._id),
      name: l.name,
      bought: l.seatsTotal,
      assigned: s.assigned,
      installed: s.installed,
      status: inUse > l.seatsTotal ? 'under' : l.seatsTotal > inUse ? 'over' : 'ok',
      gap: inUse - l.seatsTotal,
      unusedYearlyCost: round2(seatYearCost(l) * Math.max(0, l.seatsTotal - inUse)),
      yearlyCost: s.annualCost,
      currency: l.currency,
      utilisationPercent: s.utilisationPercent,
    });
  }
  const perTeam = teams.map((t) => {
    const members = new Set(t.memberIds.map(String));
    const byCurrency = new Map<string, number>();
    let seats = 0;
    for (const l of lics) {
      const held = l.assignedUserIds.filter((u) => members.has(String(u))).length;
      if (!held) continue;
      seats += held;
      byCurrency.set(l.currency, round2((byCurrency.get(l.currency) ?? 0) + held * seatYearCost(l)));
    }
    return { teamId: String(t._id), team: t.name, seats, yearlyCost: [...byCurrency.entries()].map(([currency, amount]) => ({ currency, amount })) };
  }).filter((t) => t.seats > 0);
  return { products, perTeam };
}

// ── Settings ────────────────────────────────────────────────────────────────

export async function getSettings(ws: Ws) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  return { licenceApprovalAbove: await approvalThreshold(orgOid) };
}

export async function updateSettings(ws: Ws, input: Record<string, unknown>, actorId: string) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const raw = input.licenceApprovalAbove;
  const v = raw === null || raw === '' ? null : Number(raw);
  if (v !== null && (!Number.isFinite(v) || v < 0)) throw new ApiError(400, 'The approval threshold is an amount, zero or more, or empty for none');
  await AssetLifecycleSettings.updateOne({ taskflowOrganizationId: orgOid }, { $set: { licenceApprovalAbove: v }, $setOnInsert: { taskflowOrganizationId: orgOid } }, { upsert: true });
  logAudit({ userId: actorId, action: 'assets.licence.settings', resourceType: 'asset_settings', resourceId: orgId, meta: { workspaceId: orgId, licenceApprovalAbove: v } });
  return getSettings(ws);
}

/** Owner, reclaim period and decision lead time for one licence. */
export async function updateLicencePolicy(ws: Ws, licenseId: string, input: Record<string, unknown>, actorId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const lic = await loadLicence(orgOid, licenseId);
  if (input.ownerUserId !== undefined) lic.ownerUserId = input.ownerUserId ? oid(String(input.ownerUserId)) : undefined;
  for (const key of ['reclaimAfterDays', 'decisionLeadDays'] as const) {
    if (input[key] === undefined) continue;
    const n = Number(input[key]);
    if (!Number.isInteger(n) || n < 1 || n > 365) throw new ApiError(400, `${key === 'reclaimAfterDays' ? 'Reclaim after' : 'Decide'} is a number of days from 1 to 365`);
    lic[key] = n;
  }
  await lic.save();
  logAudit({ userId: actorId, action: 'assets.licence.policy', resourceType: 'asset_license', resourceId: licenseId, meta: { workspaceId: String(orgOid), owner: lic.ownerUserId ? String(lic.ownerUserId) : null, reclaimAfterDays: lic.reclaimAfterDays, decisionLeadDays: lic.decisionLeadDays } });
  return lic.toObject();
}
