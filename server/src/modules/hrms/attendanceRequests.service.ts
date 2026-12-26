/**
 * Attendance corrections and work from home from Me (AUT-183).
 *
 * - A correction is for a past day within the workspace's window (30 days by default): the status wanted, in and out
 *   times, a reason and optionally a file. A day in a closed payroll month can only be asked about when HR allows it,
 *   and then HR with payroll rights approves it and the difference goes into the next run (AUT-179).
 * - Work from home is for days ahead, one or a range of working days, within the monthly limit when there is one.
 * - The reporting manager approves it (My team), then HR when the workspace asks for that; with the attendance request
 *   approval chain on, the chain decides. Nobody approves their own. Approving it sets the days with
 *   `source: regularized` and keeps what each day said before in its history.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';
import { cancelForRecord, decideForRecord, isApprovalChainEnabled, submitForApproval } from '../approvals/approvals.service';
import { usersWithPermission } from '../auth/usersWithPermission';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { logAudit } from '../auditLogs/logAudit';
import { saveUpload } from '../uploads/files.service';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsAttendance } from './models/hrmsAttendance.model';
import { HrmsLeaveRequest } from './models/hrmsLeaveRequest.model';
import { HrmsHoliday, HrmsSettings } from './models/hrmsPolicy.model';
import { HrmsAttendanceRequest, type AttendanceRequestStatus } from './models/hrmsAttendanceRequest.model';
import { attendanceDay, localToday } from './attendanceDay';
import { closedPeriods, periodLabel, periodsBetween, settleClosedPeriods } from './closedPeriod';
import { calendarDay } from './lossOfPay';
import { loadShiftCalendar } from './shiftCalendar';
import { defaultHoursFor } from './shifts.service';
import { directReportIds, managerUserIdOf } from './managers';
import { type Reach, employeeFilter, reaches } from './dataScope';

type Oid = mongoose.Types.ObjectId;
const DAY = 86_400_000;
const HALF = DAY / 2;
const ymd = (d: Date) => new Date(d).toISOString().slice(0, 10);
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const STATUSES = ['present', 'remote', 'half_day'] as const;
const POPULATE = 'name employeeCode department';
const H = TASK_FLOW_PERMISSIONS.TASKFLOW.HR;

export type AttendanceRequestRules = { correctionWindowDays: number; correctionsInClosedMonths: boolean; attendanceRequestsNeedHr: boolean; wfhDaysPerMonth: number | null };

export async function requestRules(orgOid: Oid): Promise<AttendanceRequestRules> {
  const s = await HrmsSettings.findOne({ taskflowOrganizationId: orgOid }).select('correctionWindowDays correctionsInClosedMonths attendanceRequestsNeedHr wfhDaysPerMonth').lean();
  return {
    correctionWindowDays: s?.correctionWindowDays ?? 30,
    correctionsInClosedMonths: s?.correctionsInClosedMonths ?? false,
    attendanceRequestsNeedHr: s?.attendanceRequestsNeedHr ?? false,
    wfhDaysPerMonth: s?.wfhDaysPerMonth ?? null,
  };
}

/** Minutes between two "HH:MM" times, or null when either is missing. */
export function minutesBetween(inTime: string, outTime: string): number | null {
  if (!inTime || !outTime) return null;
  const m = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  return m(outTime) - m(inTime);
}

/** Work-from-home days already asked for or approved in each month, by "YYYY-MM". */
export function wfhDaysByMonth(dates: Date[]): Map<string, number> {
  const by = new Map<string, number>();
  for (const d of dates) by.set(ymd(d).slice(0, 7), (by.get(ymd(d).slice(0, 7)) ?? 0) + 1);
  return by;
}

/** Working days from..to for this person: their shift's days, else the workspace week, without public holidays. */
async function workingDays(orgOid: Oid, e: { _id: unknown; location?: string | null }, from: Date, to: Date): Promise<Date[]> {
  const cal = await loadShiftCalendar(orgOid, [e._id], from, to);
  const holidays = new Set(
    (await HrmsHoliday.find({ taskflowOrganizationId: orgOid, optional: false, date: { $gte: new Date(from.getTime() - HALF), $lte: new Date(to.getTime() + HALF) } }).select('date location').lean())
      .filter((h) => !h.location || h.location === (e.location ?? ''))
      .map((h) => calendarDay(h.date))
  );
  const out: Date[] = [];
  for (let d = from; d <= to; d = new Date(d.getTime() + DAY)) if (!cal.isOffDay(e._id, d) && !holidays.has(ymd(d))) out.push(d);
  return out;
}

/** Who decides at the manager stage: the manager's account, else people who manage attendance. Never the person or whoever asked. */
async function stageApprovers(orgId: string, e: { userId?: unknown; managerId?: unknown }, stage: 'manager' | 'hr', requestedBy: string, closed: boolean) {
  const own = e.userId ? String(e.userId) : '';
  const usable = (ids: string[]) => ids.filter((u) => u !== own && u !== requestedBy);
  if (stage === 'manager') {
    const manager = await managerUserIdOf(e);
    if (manager && usable([manager]).length) return { ids: [manager], manager };
  }
  const hr = usable(await usersWithPermission(H.ATTENDANCE.MANAGE, orgId));
  if (!closed) return { ids: hr };
  // A closed month also needs payroll rights (AUT-179).
  const payroll = new Set(await usersWithPermission(H.PAYROLL.MANAGE, orgId));
  return { ids: hr.filter((u) => payroll.has(u)) };
}

type Employee = { _id: unknown; taskflowOrganizationId: unknown; userId?: unknown; managerId?: unknown; name: string; location?: string | null };

/** Ask for a correction or for work from home. `actorUserId` is the person asking, from Me. */
export async function createRequest(
  ws: string | null | undefined,
  employee: Employee,
  input: { kind?: unknown; date?: unknown; from?: unknown; to?: unknown; status?: unknown; inTime?: unknown; outTime?: unknown; reason?: unknown },
  file: { buffer: Buffer; originalName: string; mimeType: string } | undefined,
  actorUserId: string
) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const rules = await requestRules(orgOid);
  const kind = input.kind === 'wfh' ? 'wfh' : 'correction';
  const reason = String(input.reason ?? '').trim();
  if (reason.length < 3) throw new ApiError(400, 'Say why');
  const today = localToday();
  let dates: Date[];
  let status: (typeof STATUSES)[number];
  let inTime = '';
  let outTime = '';
  let closed: string[] = [];

  if (kind === 'correction') {
    const day = attendanceDay(input.date);
    if (day.getTime() >= today.getTime()) throw new ApiError(400, 'A correction is for a day already past. For today, mark your attendance as usual.');
    if (day.getTime() < today.getTime() - rules.correctionWindowDays * DAY) throw new ApiError(400, `Corrections can go back ${rules.correctionWindowDays} days. Ask HR about an older day.`);
    status = STATUSES.includes(input.status as never) ? (input.status as (typeof STATUSES)[number]) : 'present';
    inTime = String(input.inTime ?? '').trim();
    outTime = String(input.outTime ?? '').trim();
    if ((inTime && !TIME.test(inTime)) || (outTime && !TIME.test(outTime))) throw new ApiError(400, 'Times must be 24-hour times such as 09:30');
    const mins = minutesBetween(inTime, outTime);
    if (mins !== null && mins <= 0) throw new ApiError(400, 'The out time must be after the in time');
    closed = await closedPeriods(orgOid, periodsBetween(day, day));
    if (closed.length && !rules.correctionsInClosedMonths) {
      throw new ApiError(409, `Payroll for ${periodLabel(closed[0])} is closed, so this day can't be corrected from Me. Ask HR.`, { code: 'PAYROLL_PERIOD_CLOSED', periods: closed });
    }
    dates = [day];
  } else {
    const from = attendanceDay(input.from ?? input.date);
    const to = input.to ? attendanceDay(input.to) : from;
    if (from.getTime() < today.getTime()) throw new ApiError(400, 'Work from home is asked for ahead: choose today or a later day');
    if (to.getTime() < from.getTime()) throw new ApiError(400, 'The last day must be on or after the first');
    if (to.getTime() - from.getTime() > 62 * DAY) throw new ApiError(400, 'Ask for at most two months at a time');
    status = 'remote';
    dates = await workingDays(orgOid, employee, from, to);
    if (!dates.length) throw new ApiError(400, 'Those are all days off');
    // Days of approved leave are left out.
    const leave = await HrmsLeaveRequest.find({ employeeId: employee._id, status: 'approved', startDate: { $lte: new Date(to.getTime() + HALF) }, endDate: { $gte: new Date(from.getTime() - HALF) } }).select('startDate endDate').lean();
    dates = dates.filter((d) => !leave.some((l) => calendarDay(l.startDate) <= ymd(d) && calendarDay(l.endDate) >= ymd(d)));
    if (!dates.length) throw new ApiError(400, 'You are on leave on all those days');
    if (rules.wfhDaysPerMonth !== null) {
      const taken = await HrmsAttendanceRequest.find({ employeeId: employee._id, kind: 'wfh', state: { $in: ['pending', 'approved'] } }).select('dates').lean();
      const used = wfhDaysByMonth(taken.flatMap((t) => t.dates));
      for (const [month, n] of wfhDaysByMonth(dates)) {
        const total = (used.get(month) ?? 0) + n;
        if (total > rules.wfhDaysPerMonth) {
          throw new ApiError(400, `That is ${total} work-from-home days in ${periodLabel(month)}; the limit is ${rules.wfhDaysPerMonth} a month${used.get(month) ? `, and ${used.get(month)} are already asked for` : ''}.`, { code: 'WFH_LIMIT' });
        }
      }
    }
  }
  const open = await HrmsAttendanceRequest.findOne({ employeeId: employee._id, state: 'pending', dates: { $in: dates } }).select('dates').lean();
  if (open) throw new ApiError(409, 'You already have a request waiting for one of these days');

  const attachment = file?.buffer?.length ? await saveUpload(file).then((s) => ({ key: s.key, originalName: s.originalName, mimeType: s.mimeType, size: s.size })) : null;
  const closedMonth = closed.length > 0;
  const firstStage = (await managerUserIdOf(employee)) ? 'manager' : 'hr';
  const req = await HrmsAttendanceRequest.create({
    taskflowOrganizationId: orgOid,
    employeeId: employee._id,
    kind,
    dates,
    status,
    inTime,
    outTime,
    reason: reason.slice(0, 1000),
    attachment,
    state: 'pending',
    stage: firstStage,
    closedMonths: closed,
    requestedBy: actorUserId,
  });
  logAudit({ userId: actorUserId, action: 'hr.attendance_request.create', resourceType: 'employee', resourceId: String(employee._id), meta: { requestId: String(req._id), kind, dates: dates.map(ymd), status } });

  if (await isApprovalChainEnabled(orgId, 'attendance_request')) {
    try {
      await submitForApproval(orgId, 'attendance_request', String(req._id), actorUserId);
    } catch (err) {
      await HrmsAttendanceRequest.deleteOne({ _id: req._id });
      throw err;
    }
  } else {
    const { ids, manager } = await stageApprovers(orgId, employee, firstStage, actorUserId, closedMonth && firstStage === 'hr');
    if (!ids.length) {
      await HrmsAttendanceRequest.deleteOne({ _id: req._id });
      throw new ApiError(400, 'Nobody else can approve this yet. Ask HR to set your reporting manager.');
    }
    const what = kind === 'wfh' ? `Work from home on ${dates.length} day(s) from ${ymd(dates[0])}` : `Correction for ${ymd(dates[0])}: ${status.replace('_', ' ')}`;
    await Promise.all(ids.map((userId) => notifyUser({ userId, eventKey: 'approval_requested', title: `${employee.name}: ${kind === 'wfh' ? 'work from home' : 'attendance correction'}`, body: what, link: userId === manager ? '/me?tab=team' : '/hrms/attendance?tab=requests' }).catch(() => undefined)));
  }
  return HrmsAttendanceRequest.findById(req._id).lean();
}

export async function myRequests(ws: string | null | undefined, employee: { _id: unknown }) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const [requests, rules] = await Promise.all([
    HrmsAttendanceRequest.find({ taskflowOrganizationId: orgOid, employeeId: employee._id }).select('-attachment.key').populate('decidedBy', 'name').sort({ createdAt: -1 }).limit(100).lean(),
    requestRules(orgOid),
  ]);
  return { requests, rules: { correctionWindowDays: rules.correctionWindowDays, wfhDaysPerMonth: rules.wfhDaysPerMonth, correctionsInClosedMonths: rules.correctionsInClosedMonths } };
}

export async function teamRequests(orgOid: Oid, reports: Oid[]) {
  return HrmsAttendanceRequest.find({ taskflowOrganizationId: orgOid, employeeId: { $in: reports }, state: 'pending', stage: 'manager' }).select('-attachment.key').populate('employeeId', 'name').sort({ createdAt: 1 }).limit(200).lean();
}

export async function listRequests(ws: string | null | undefined, query: { state?: string } = {}, reach: Reach = null) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid, ...employeeFilter(reach, 'employeeId') };
  if (query.state) filter.state = String(query.state);
  return HrmsAttendanceRequest.find(filter).select('-attachment.key').populate('employeeId', POPULATE).populate('decidedBy', 'name').sort({ createdAt: -1 }).limit(500).lean();
}

type Decision = 'approved' | 'rejected' | 'cancelled';
type Actor = { userId: string; permissions?: string[] };

/**
 * Decide a request. `as`: the manager from My team (only their reports, only at the manager stage), or HR (any stage,
 * within reach). With the chain on, approve and reject act on the chain.
 */
export async function decideRequest(ws: string | null | undefined, id: string, decision: Decision, actor: Actor, opts: { as: 'manager' | 'hr' | 'self'; note?: unknown; reach?: Reach }) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  if (!['approved', 'rejected', 'cancelled'].includes(decision)) throw new ApiError(400, 'Choose approved, rejected or cancelled');
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Request not found');
  const r = await HrmsAttendanceRequest.findOne({ _id: id, taskflowOrganizationId: orgOid }).lean();
  if (!r || (opts.as === 'hr' && !reaches(opts.reach ?? null, r.employeeId))) throw new ApiError(404, 'Request not found');
  if (opts.as === 'manager') {
    const reports = await directReportIds(orgOid, actor.userId);
    if (!reports.some((x) => String(x) === String(r.employeeId)) || r.stage !== 'manager') throw new ApiError(404, 'Request not found');
  }
  if (r.state !== 'pending') throw new ApiError(409, `This request is already ${r.state}`);
  if (opts.as === 'self' && decision !== 'cancelled') throw new ApiError(403, 'You can only cancel your own request');
  const note = opts.note ? String(opts.note).slice(0, 500) : undefined;
  if (await isApprovalChainEnabled(orgId, 'attendance_request')) {
    if (decision === 'cancelled') await cancelForRecord(orgId, 'attendance_request', id, actor.userId, 'Request cancelled');
    else {
      await decideForRecord(orgId, 'attendance_request', id, actor, decision === 'approved' ? 'approve' : 'reject', note);
      return HrmsAttendanceRequest.findById(id).populate('employeeId', POPULATE).lean();
    }
  }
  return applyDecision(id, orgId, decision, actor.userId, { note, permissions: actor.permissions, viaChain: false });
}

/** Write a decision; the approval engine calls it with `viaChain` once its chain has finished. */
export async function applyDecision(id: string, ws: string | null | undefined, decision: Decision, userId: string, opts: { note?: string; permissions?: string[]; viaChain?: boolean } = {}) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const r = await HrmsAttendanceRequest.findOne({ _id: id, taskflowOrganizationId: orgOid }).lean();
  if (!r) throw new ApiError(404, 'Request not found');
  if (r.state !== 'pending') throw new ApiError(409, `This request is already ${r.state}`);
  const e = await HrmsEmployee.findById(r.employeeId).select('name userId managerId taskflowOrganizationId').lean();
  if (decision !== 'cancelled') {
    if (e?.userId && String(e.userId) === userId) throw new ApiError(403, 'You cannot approve or reject your own request');
    if (String(r.requestedBy) === userId) throw new ApiError(403, 'You cannot approve or reject a request you made');
  }
  const closed = (r.closedMonths ?? []).length > 0;
  const rules = await requestRules(orgOid);

  // The manager approved: on to HR when the workspace asks for it or the month is closed.
  if (decision === 'approved' && !opts.viaChain && r.stage === 'manager' && (rules.attendanceRequestsNeedHr || closed)) {
    const moved = await HrmsAttendanceRequest.updateOne({ _id: r._id, state: 'pending', stage: 'manager' }, { $set: { stage: 'hr', managerDecision: { by: userId, at: new Date(), note: opts.note } } });
    if (!moved.modifiedCount) throw new ApiError(409, 'This request has just been changed by someone else');
    const { ids } = await stageApprovers(orgId, e ?? {}, 'hr', String(r.requestedBy), closed);
    await Promise.all(ids.filter((u) => u !== userId).map((u) => notifyUser({ userId: u, eventKey: 'approval_requested', title: `${e?.name ?? 'Someone'}: approved by their manager`, body: `${r.kind === 'wfh' ? 'Work from home' : 'Attendance correction'} from ${ymd(r.dates[0])}`, link: '/hrms/attendance?tab=requests' }).catch(() => undefined)));
    logAudit({ userId, action: 'hr.attendance_request.manager_approved', resourceType: 'employee', resourceId: String(r.employeeId), meta: { requestId: id } });
    return HrmsAttendanceRequest.findById(r._id).populate('employeeId', POPULATE).lean();
  }

  // A closed month is settled in the next payroll run, by someone with payroll rights (AUT-179).
  let settle: { periods: string[]; reason: string; userId: string } | null = null;
  if (decision === 'approved' && closed) {
    const still = await closedPeriods(orgOid, r.closedMonths);
    if (still.length) {
      if (!opts.viaChain && !userHasPermission(opts.permissions ?? [], H.PAYROLL.MANAGE)) throw new ApiError(403, `Payroll for ${periodLabel(still[0])} is closed. Someone who manages payroll approves this one.`);
      settle = { periods: still, reason: `Attendance correction: ${r.reason}`.slice(0, 300), userId };
    }
  }
  const state: AttendanceRequestStatus = decision;
  const won = await HrmsAttendanceRequest.updateOne({ _id: r._id, state: 'pending' }, { $set: { state, decidedBy: userId, decidedAt: new Date(), decisionNote: opts.note } });
  if (!won.modifiedCount) throw new ApiError(409, 'This request has just been changed by someone else');
  if (decision === 'approved') await applyToAttendance(orgOid, r, userId);
  if (settle) await settleClosedPeriods(orgOid, [r.employeeId], settle, { kind: 'attendance', id: r._id });
  logAudit({ userId, action: `hr.attendance_request.${decision}`, resourceType: 'employee', resourceId: String(r.employeeId), meta: { requestId: id, kind: r.kind, dates: r.dates.map(ymd) } });
  if (e?.userId && String(e.userId) !== userId && decision !== 'cancelled') {
    void notifyUser({ userId: String(e.userId), eventKey: 'approval_decided', title: `${r.kind === 'wfh' ? 'Work from home' : 'Attendance correction'} ${decision}`, body: `From ${ymd(r.dates[0])}`, link: '/me?tab=attendance' }).catch(() => undefined);
  }
  return HrmsAttendanceRequest.findById(r._id).populate('employeeId', POPULATE).lean();
}

/** Each day gets the status, hours and times asked for, marked regularized, with what it said before kept. */
async function applyToAttendance(orgOid: Oid, r: { _id: unknown; employeeId: unknown; dates: Date[]; status: string; inTime?: string | null; outTime?: string | null; reason: string }, by: string) {
  for (const day of r.dates) {
    const before = await HrmsAttendance.findOne({ taskflowOrganizationId: orgOid, employeeId: r.employeeId, date: day }).select('status hoursWorked firstIn lastOut source').lean();
    const shiftHours = (await defaultHoursFor(orgOid, [r.employeeId], day)).get(String(r.employeeId)) ?? 8;
    const mins = minutesBetween(r.inTime ?? '', r.outTime ?? '');
    const hours = mins !== null ? Math.round((mins / 60) * 100) / 100 : r.status === 'half_day' ? Math.round(shiftHours * 50) / 100 : shiftHours;
    const at = (t?: string | null) => (t ? new Date(`${ymd(day)}T${t}:00Z`) : undefined);
    await HrmsAttendance.updateOne(
      { taskflowOrganizationId: orgOid, employeeId: r.employeeId, date: day },
      {
        $set: {
          status: r.status,
          hoursWorked: hours,
          source: 'regularized',
          markedBy: new mongoose.Types.ObjectId(by),
          ...(r.inTime ? { firstIn: at(r.inTime) } : {}),
          ...(r.outTime ? { lastOut: at(r.outTime) } : {}),
        },
        $push: { history: { at: new Date(), by: new mongoose.Types.ObjectId(by), requestId: r._id, reason: r.reason.slice(0, 300), from: before ? { status: before.status, hoursWorked: before.hoursWorked, firstIn: before.firstIn, lastOut: before.lastOut, source: before.source } : null } },
      },
      { upsert: true }
    );
  }
}

/** The file attached to a request, for the person, their manager or HR. */
export async function requestFile(ws: string | null | undefined, id: string, who: { userId: string; employeeId?: unknown; hrReach?: Reach | undefined }) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'File not found');
  const r = await HrmsAttendanceRequest.findOne({ _id: id, taskflowOrganizationId: orgOid }).lean();
  if (!r?.attachment?.key) throw new ApiError(404, 'File not found');
  const own = who.employeeId && String(who.employeeId) === String(r.employeeId);
  const managed = (await directReportIds(orgOid, who.userId)).some((x) => String(x) === String(r.employeeId));
  const hr = who.hrReach !== undefined && reaches(who.hrReach, r.employeeId);
  if (!own && !managed && !hr) throw new ApiError(404, 'File not found');
  return { key: r.attachment.key, name: r.attachment.originalName ?? 'attachment' };
}
