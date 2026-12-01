/**
 * Comp-off claims (AUT-55): someone who worked a weekend or holiday claims a day off for it. The claim is tied to
 * that day's attendance, approved like leave (their manager, or the leave approval chain), and once approved adds
 * to the comp-off leave type's balance until it expires (see compOffLots).
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { cancelForRecord, decideForRecord, isApprovalChainEnabled, submitForApproval } from '../approvals/approvals.service';
import { usersWithPermission } from '../auth/usersWithPermission';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { logAudit } from '../auditLogs/logAudit';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsAttendance } from './models/hrmsAttendance.model';
import { HrmsHoliday, HrmsLeaveType, HrmsSettings } from './models/hrmsPolicy.model';
import { HrmsCompOff, type CompOffStatus } from './models/hrmsCompOff.model';
import { attendanceDay, localToday } from './attendanceDay';
import { expiryFor } from './compOffLots';
import { managerUserIdOf } from './managers';
import { loadShiftCalendar } from './shiftCalendar';
import { type Reach, assertReaches, employeeFilter, reaches } from './dataScope';

type Oid = mongoose.Types.ObjectId;
const HALF = 12 * 60 * 60 * 1000;
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const ymd = (d: Date) => new Date(d).toISOString().slice(0, 10);

/** Days worked by attendance status. Absent and holiday rows are not work. */
const WORKED: Record<string, number> = { present: 1, remote: 1, half_day: 0.5 };

/** The workspace's comp-off leave type, if HR has set one up. */
export async function compOffType(orgOid: Oid) {
  return HrmsLeaveType.findOne({ taskflowOrganizationId: orgOid, compOff: true, active: true }).lean();
}

/** Why a day can earn comp-off for this person: a weekend day or a (non-optional) holiday where they work. */
async function claimableBecause(orgOid: Oid, employee: { _id: unknown; location?: string | null }, day: Date): Promise<string | null> {
  const holiday = await HrmsHoliday.findOne({
    taskflowOrganizationId: orgOid,
    optional: false,
    date: { $gte: new Date(day.getTime() - HALF), $lte: new Date(day.getTime() + HALF) },
    $or: [{ location: null }, { location: '' }, ...(employee.location ? [{ location: employee.location }] : [])],
  })
    .select('name')
    .lean();
  if (holiday) return holiday.name;
  // A day off on their shift, or a company weekend day when they have no shift (AUT-56).
  const plan = (await loadShiftCalendar(orgOid, [employee._id], day, day)).dayPlan(employee._id, day);
  if (!plan.off) return null;
  return plan.shift ? `${WEEKDAYS[day.getUTCDay()]}, off on ${plan.shift.name}` : WEEKDAYS[day.getUTCDay()];
}

/** Attendance for one HR day (records made at local midnight land within half a day of it). */
async function attendanceOn(orgOid: Oid, employeeId: unknown, day: Date) {
  return HrmsAttendance.findOne({
    taskflowOrganizationId: orgOid,
    employeeId,
    date: { $gte: new Date(day.getTime() - HALF), $lte: new Date(day.getTime() + HALF) },
  }).lean();
}

/**
 * Who approves leave for this person when no approval chain is on: their manager's account, else HR's
 * configured leave approvers, else anyone who can manage leave. Never the person asking or the employee.
 */
export async function leaveApproverIds(employee: { userId?: unknown; managerId?: unknown; taskflowOrganizationId: unknown }, requesterUserId?: string): Promise<{ ids: string[]; manager?: string }> {
  const own = employee.userId ? String(employee.userId) : undefined;
  const manager = await managerUserIdOf(employee);
  const usable = (ids: string[]) => ids.filter((u) => u !== requesterUserId && u !== own);
  if (manager && usable([manager]).length) return { ids: [manager], manager };
  const settings = await HrmsSettings.findOne({ taskflowOrganizationId: employee.taskflowOrganizationId }).select('leaveApproverUserIds').lean();
  const configured = usable((settings?.leaveApproverUserIds ?? []).map(String));
  if (configured.length) return { ids: configured };
  return { ids: usable(await usersWithPermission(TASK_FLOW_PERMISSIONS.TASKFLOW.HR.LEAVE.MANAGE, String(employee.taskflowOrganizationId))) };
}

function shape(c: Record<string, unknown> & { status: string; expiresOn?: Date | null; remaining: number }) {
  const expired = c.status === 'approved' && !!c.expiresOn && new Date(c.expiresOn) <= localToday();
  return { ...c, expired, expiredDays: expired ? c.remaining : 0 };
}

export async function listCompOff(workspaceId: string | null | undefined, query: { status?: string; employeeId?: string } = {}, reach: Reach = null) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid, ...employeeFilter(reach, 'employeeId') };
  if (query.status) filter.status = String(query.status);
  if (query.employeeId) {
    if (!reaches(reach, query.employeeId)) return [];
    filter.employeeId = query.employeeId;
  }
  const rows = await HrmsCompOff.find(filter).populate('employeeId', 'name employeeCode department').populate('decidedBy', 'name').sort({ workDate: -1 }).limit(500).lean();
  return rows.map((r) => shape(r as never));
}

/** Claim comp-off for a weekend or holiday worked. `actorUserId` is who files it: the employee, or HR for them. */
export async function claimCompOff(
  workspaceId: string | null | undefined,
  input: { employeeId?: unknown; workDate?: unknown; halfDay?: unknown; reason?: unknown },
  actorUserId: string,
  reach: Reach = null
) {
  assertReaches(reach, input.employeeId);
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  if (!mongoose.isValidObjectId(input.employeeId)) throw new ApiError(404, 'Employee not found');
  const employee = await HrmsEmployee.findOne({ _id: input.employeeId, taskflowOrganizationId: orgOid }).lean();
  if (!employee || employee.status === 'terminated') throw new ApiError(404, 'Employee not found');
  const type = await compOffType(orgOid);
  if (!type) throw new ApiError(400, 'Comp-off is not set up. HR can turn it on for a leave type in HR settings → Leave types.');

  const day = attendanceDay(input.workDate);
  if (day > localToday()) throw new ApiError(400, 'You can only claim a day you have already worked');
  const expires = expiryFor(day, type.compOffExpiryDays);
  if (expires && expires <= localToday()) throw new ApiError(400, `Comp-off for ${ymd(day)} would already have expired (it lasts ${type.compOffExpiryDays} days)`);
  const because = await claimableBecause(orgOid, employee, day);
  if (!because) throw new ApiError(400, `${ymd(day)} is a working day. Comp-off is earned for weekends and holidays worked.`);
  const attendance = await attendanceOn(orgOid, employee._id, day);
  const worked = attendance ? (WORKED[attendance.status] ?? 0) : 0;
  if (!attendance || !worked) throw new ApiError(400, `No work is recorded for ${ymd(day)}. Mark attendance for that day first.`);
  const days = input.halfDay ? 0.5 : worked;
  // Checked here for a clear message; the unique index on live claims stops two claims racing in at once.
  if (await HrmsCompOff.exists({ employeeId: employee._id, workDate: day, live: true })) throw new ApiError(409, `${ymd(day)} has already been claimed`);

  let claim;
  try {
    claim = await HrmsCompOff.create({
      taskflowOrganizationId: orgOid,
      employeeId: employee._id,
      workDate: day,
      dayLabel: because,
      attendanceId: attendance._id,
      days,
      reason: input.reason ? String(input.reason).trim().slice(0, 1000) : undefined,
      status: 'pending',
      live: true,
      requestedBy: actorUserId,
    });
  } catch (err) {
    if ((err as { code?: number }).code === 11000) throw new ApiError(409, `${ymd(day)} has already been claimed`);
    throw err;
  }
  logAudit({ userId: actorUserId, action: 'hr.comp_off.claim', resourceType: 'employee', resourceId: String(employee._id), meta: { claimId: String(claim._id), workDate: ymd(day), days } });

  if (await isApprovalChainEnabled(orgId, 'comp_off')) {
    try {
      await submitForApproval(orgId, 'comp_off', String(claim._id), actorUserId);
    } catch (err) {
      // No claim without someone to approve it: undo, so the day can be claimed again later.
      await HrmsCompOff.deleteOne({ _id: claim._id });
      throw err;
    }
  } else {
    const { ids, manager } = await leaveApproverIds(employee, actorUserId);
    await Promise.all(
      ids.map((userId) =>
        notifyUser({
          userId,
          eventKey: 'approval_requested',
          title: `Comp-off claim: ${employee.name}`,
          body: `${days} day(s) for working ${ymd(day)} (${because})`,
          link: userId === manager ? '/me?tab=team' : '/hrms/leave?tab=comp-off',
        }).catch(() => undefined)
      )
    );
  }
  return HrmsCompOff.findById(claim._id).populate('employeeId', 'name employeeCode department').lean();
}

/** Which decisions each claim status can take. Approved claims can only be cancelled while none of it is used. */
const MOVES: Record<CompOffStatus, Array<'approved' | 'rejected' | 'cancelled'>> = {
  pending: ['approved', 'rejected', 'cancelled'],
  approved: ['cancelled'],
  rejected: [],
  cancelled: [],
};

/**
 * Approve, reject or cancel a claim. With the leave approval chain on, approve and reject act on the chain and
 * the claim is decided when it finishes.
 */
export async function decideCompOff(
  workspaceId: string | null | undefined,
  id: string,
  status: 'approved' | 'rejected' | 'cancelled',
  actor: { userId: string; permissions?: string[] },
  opts: { reach?: Reach; onlyPending?: boolean } = {}
) {
  const orgId = requireWorkspaceId(workspaceId);
  if (!['approved', 'rejected', 'cancelled'].includes(status)) throw new ApiError(400, 'Status must be approved, rejected or cancelled');
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Comp-off claim not found');
  const claim = await HrmsCompOff.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) }).select('employeeId status').lean();
  if (!claim || !reaches(opts.reach ?? null, claim.employeeId)) throw new ApiError(404, 'Comp-off claim not found');
  if (claim.status === 'pending' && (await isApprovalChainEnabled(orgId, 'comp_off'))) {
    if (status === 'cancelled') {
      await cancelForRecord(orgId, 'comp_off', id, actor.userId, 'Comp-off claim cancelled');
    } else {
      await decideForRecord(orgId, 'comp_off', id, actor, status === 'approved' ? 'approve' : 'reject');
      return HrmsCompOff.findById(id).populate('employeeId', 'name employeeCode department').lean();
    }
  }
  return applyCompOffDecision(id, orgId, status, actor.userId, opts.onlyPending ?? false);
}

/** Write a claim's decision. Used directly by the approval engine. */
export async function applyCompOffDecision(id: string, workspaceId: string | null | undefined, status: 'approved' | 'rejected' | 'cancelled', userId: string, onlyPending = false) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const claim = await HrmsCompOff.findOne({ _id: id, taskflowOrganizationId: orgOid }).lean();
  if (!claim) throw new ApiError(404, 'Comp-off claim not found');
  const employee = await HrmsEmployee.findById(claim.employeeId).select('name userId').lean();
  // Nobody approves or rejects a claim for their own day, or one they filed (they may still cancel it).
  if (status !== 'cancelled') {
    if (employee?.userId && String(employee.userId) === userId) throw new ApiError(403, 'You cannot approve or reject your own comp-off claim');
    if (String(claim.requestedBy) === userId) throw new ApiError(403, 'You cannot approve or reject a claim you filed');
  }
  const from = (onlyPending ? ['pending'] : (Object.keys(MOVES) as CompOffStatus[]).filter((k) => MOVES[k].includes(status))) as CompOffStatus[];
  const $set: Record<string, unknown> = { status, decidedBy: userId, decidedAt: new Date() };
  if (status === 'approved') {
    const type = await compOffType(orgOid);
    if (!type) throw new ApiError(400, 'Comp-off is not set up any more, so the claim cannot be approved');
    Object.assign($set, { leaveTypeId: type._id, expiresOn: expiryFor(claim.workDate, type.compOffExpiryDays), remaining: claim.days });
  } else {
    $set.live = false;
  }
  // Decided once, in one conditional write. An approved claim is only cancelled while none of its days are used.
  const won = await HrmsCompOff.updateOne(
    { _id: claim._id, status: { $in: from }, ...(claim.status === 'approved' ? { remaining: claim.days } : {}) },
    { $set }
  );
  if (!won.modifiedCount) {
    const now = await HrmsCompOff.findById(claim._id).select('status remaining days').lean();
    if (now?.status === 'approved' && status === 'cancelled' && now.remaining < now.days) {
      throw new ApiError(409, 'Some of these days have already been taken as leave. Cancel that leave first.');
    }
    throw new ApiError(409, now?.status === 'pending' ? 'This claim has just been changed by someone else' : `This claim is already ${now?.status} and can't be ${status}`);
  }
  logAudit({ userId, action: `hr.comp_off.${status}`, resourceType: 'employee', resourceId: String(claim.employeeId), meta: { claimId: id, workDate: ymd(claim.workDate), days: claim.days } });
  if (employee?.userId && String(employee.userId) !== userId && status !== 'cancelled') {
    void notifyUser({
      userId: String(employee.userId),
      eventKey: 'approval_decided',
      title: `Comp-off ${status}`,
      body: `${claim.days} day(s) for working ${ymd(claim.workDate)}`,
      link: '/me?tab=leave',
    }).catch(() => undefined);
  }
  return HrmsCompOff.findById(claim._id).populate('employeeId', 'name employeeCode department').lean();
}
