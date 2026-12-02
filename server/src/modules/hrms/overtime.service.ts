/**
 * Overtime (AUT-57): extra time worked on a day, recorded against that day's attendance with a reason. Approved by
 * the person's manager or the overtime approval chain, never by whoever worked or filed it. Approved overtime is
 * paid by the next draft payroll run at the configured rate, or taken as comp-off (AUT-55) when the person chose that.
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
import { HrmsHoliday } from './models/hrmsPolicy.model';
import { HrmsCompOff } from './models/hrmsCompOff.model';
import { HrmsPayrollRun, HrmsPayrollSettings, OVERTIME_DEFAULTS, type OvertimeSettings } from './models/hrmsPayroll.model';
import { HrmsOvertime, type OvertimeCompensation, type OvertimeDayKind, type OvertimeStatus } from './models/hrmsOvertime.model';
import { attendanceDay, localToday } from './attendanceDay';
import { compOffType } from './compOff.service';
import { expiryFor } from './compOffLots';
import { managerUserIdOf } from './managers';
import { loadShiftCalendar, shiftMinutes } from './shiftCalendar';
import { type Reach, assertReaches, employeeFilter, reaches } from './dataScope';

type Oid = mongoose.Types.ObjectId;
const HALF = 12 * 60 * 60 * 1000;
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const ymd = (d: Date) => new Date(d).toISOString().slice(0, 10);
const round2 = (n: number) => Math.round(n * 100) / 100;
/** Attendance statuses that mean work was done that day. */
const WORKED = new Set(['present', 'remote', 'half_day']);
const POPULATE = 'name employeeCode department';

export function hoursText(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h && m ? `${h}h ${m}m` : h ? `${h}h` : `${m}m`;
}

/** The workspace's overtime settings, with defaults for anything not set. */
export async function overtimeSettings(orgOid: Oid): Promise<OvertimeSettings & { workingDaysPerMonth: number }> {
  const doc = await HrmsPayrollSettings.findOne({ taskflowOrganizationId: orgOid }).select('overtime workingDaysPerMonth').lean();
  const o = (doc?.overtime ?? {}) as Partial<OvertimeSettings>;
  return {
    rate: o.rate ?? OVERTIME_DEFAULTS.rate,
    offDayRate: o.offDayRate ?? OVERTIME_DEFAULTS.offDayRate,
    basis: o.basis ?? OVERTIME_DEFAULTS.basis,
    hoursPerDay: o.hoursPerDay ?? OVERTIME_DEFAULTS.hoursPerDay,
    maxMinutesPerDay: o.maxMinutesPerDay ?? OVERTIME_DEFAULTS.maxMinutesPerDay,
    allowCompOff: o.allowCompOff ?? OVERTIME_DEFAULTS.allowCompOff,
    workingDaysPerMonth: doc?.workingDaysPerMonth ?? 22,
  };
}

/**
 * Hourly pay for overtime: the employee's hourly cost rate when the basis is hourly cost and they have one,
 * otherwise monthly CTC ÷ payroll working days ÷ hours per day.
 */
export function hourlyPay(e: { annualCtc?: number | null; hourlyCostRate?: number | null }, s: Pick<OvertimeSettings, 'basis' | 'hoursPerDay'> & { workingDaysPerMonth: number }): number {
  if (s.basis === 'hourly_cost' && (e.hourlyCostRate ?? 0) > 0) return round2(e.hourlyCostRate!);
  const monthly = (e.annualCtc ?? 0) / 12;
  return round2(monthly / Math.max(1, s.workingDaysPerMonth) / Math.max(1, s.hoursPerDay));
}

/** Pay for overtime minutes at an hourly rate and a multiplier. */
export const overtimePay = (minutes: number, hourly: number, rate: number) => round2((minutes / 60) * hourly * rate);

/** What kind of day it was for this person, and how long their scheduled day is. */
async function dayFor(orgOid: Oid, employee: { _id: unknown; location?: string | null }, day: Date, hoursPerDay: number) {
  const holiday = await HrmsHoliday.findOne({
    taskflowOrganizationId: orgOid,
    optional: false,
    date: { $gte: new Date(day.getTime() - HALF), $lte: new Date(day.getTime() + HALF) },
    $or: [{ location: null }, { location: '' }, ...(employee.location ? [{ location: employee.location }] : [])],
  })
    .select('name')
    .lean();
  const plan = (await loadShiftCalendar(orgOid, [employee._id], day, day)).dayPlan(employee._id, day);
  const scheduled = plan.shift ? shiftMinutes(plan.shift) : hoursPerDay * 60;
  const kind: OvertimeDayKind = holiday ? 'holiday' : plan.off ? 'off' : 'working';
  const label = holiday ? holiday.name : plan.off ? (plan.shift ? `${WEEKDAYS[day.getUTCDay()]}, off on ${plan.shift.name}` : WEEKDAYS[day.getUTCDay()]) : '';
  return { kind, label, scheduled };
}

/** Comp-off days earned for overtime: a full day for a scheduled day's length, half for half of it. */
export function compOffDaysFor(minutes: number, scheduledMinutes: number): number {
  if (minutes >= scheduledMinutes) return 1;
  if (minutes >= scheduledMinutes / 2) return 0.5;
  return 0;
}

/** Who decides overtime without a chain: the manager, else people who manage attendance. Never the worker or filer. */
async function approverIds(employee: { userId?: unknown; managerId?: unknown; taskflowOrganizationId: unknown }, requesterUserId?: string) {
  const own = employee.userId ? String(employee.userId) : undefined;
  const usable = (ids: string[]) => ids.filter((u) => u !== requesterUserId && u !== own);
  const manager = await managerUserIdOf(employee);
  if (manager && usable([manager]).length) return { ids: [manager], manager };
  return { ids: usable(await usersWithPermission(TASK_FLOW_PERMISSIONS.TASKFLOW.HR.ATTENDANCE.MANAGE, String(employee.taskflowOrganizationId))) };
}

export async function listOvertime(workspaceId: string | null | undefined, query: { status?: string; employeeId?: string } = {}, reach: Reach = null) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid, ...employeeFilter(reach, 'employeeId') };
  if (query.status) filter.status = String(query.status);
  if (query.employeeId) {
    if (!reaches(reach, query.employeeId)) return [];
    filter.employeeId = query.employeeId;
  }
  return HrmsOvertime.find(filter)
    .populate('employeeId', POPULATE)
    .populate('decidedBy', 'name')
    .populate('payrollRunId', 'period status')
    .sort({ workDate: -1, createdAt: -1 })
    .limit(500)
    .lean();
}

/** Record overtime for a day already worked. `actorUserId` files it: the employee, or HR for them. */
export async function claimOvertime(
  workspaceId: string | null | undefined,
  input: { employeeId?: unknown; workDate?: unknown; minutes?: unknown; hours?: unknown; reason?: unknown; compensation?: unknown },
  actorUserId: string,
  reach: Reach = null
) {
  assertReaches(reach, input.employeeId);
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  if (!mongoose.isValidObjectId(input.employeeId)) throw new ApiError(404, 'Employee not found');
  const employee = await HrmsEmployee.findOne({ _id: input.employeeId, taskflowOrganizationId: orgOid }).lean();
  if (!employee || employee.status === 'terminated') throw new ApiError(404, 'Employee not found');
  const settings = await overtimeSettings(orgOid);

  const day = attendanceDay(input.workDate);
  if (day > localToday()) throw new ApiError(400, 'You can only record overtime for a day already worked');
  const minutes = input.minutes !== undefined && input.minutes !== '' ? Number(input.minutes) : Math.round(Number(input.hours) * 60);
  if (!Number.isInteger(minutes) || minutes < 15) throw new ApiError(400, 'Overtime must be at least 15 minutes, in whole minutes');
  if (minutes > settings.maxMinutesPerDay) throw new ApiError(400, `At most ${hoursText(settings.maxMinutesPerDay)} of overtime can be recorded for one day`);
  const reason = String(input.reason ?? '').trim();
  if (!reason) throw new ApiError(400, 'Say what the overtime was for');
  const compensation: OvertimeCompensation = input.compensation === 'comp_off' ? 'comp_off' : 'pay';

  const attendance = await HrmsAttendance.findOne({
    taskflowOrganizationId: orgOid,
    employeeId: employee._id,
    date: { $gte: new Date(day.getTime() - HALF), $lte: new Date(day.getTime() + HALF) },
  }).lean();
  if (!attendance || !WORKED.has(attendance.status)) throw new ApiError(400, `No work is recorded for ${ymd(day)}. Mark attendance for that day first.`);
  const { kind, label, scheduled } = await dayFor(orgOid, employee, day, settings.hoursPerDay);

  let compOffDays: number | undefined;
  if (compensation === 'comp_off') {
    if (!settings.allowCompOff) throw new ApiError(400, 'Comp-off instead of overtime pay is turned off');
    if (!(await compOffType(orgOid))) throw new ApiError(400, 'Comp-off is not set up. HR can turn it on for a leave type in HR settings → Leave types.');
    compOffDays = compOffDaysFor(minutes, scheduled);
    if (!compOffDays) throw new ApiError(400, `Comp-off needs at least half a working day of overtime (${hoursText(Math.ceil(scheduled / 2))})`);
    if (await HrmsCompOff.exists({ employeeId: employee._id, workDate: day, live: true })) throw new ApiError(409, `Comp-off has already been claimed for ${ymd(day)}`);
  }
  if (await HrmsOvertime.exists({ employeeId: employee._id, workDate: day, live: true })) throw new ApiError(409, `Overtime for ${ymd(day)} has already been recorded`);

  let claim;
  try {
    claim = await HrmsOvertime.create({
      taskflowOrganizationId: orgOid,
      employeeId: employee._id,
      workDate: day,
      dayKind: kind,
      dayLabel: label,
      attendanceId: attendance._id,
      minutes,
      reason: reason.slice(0, 1000),
      compensation,
      compOffDays,
      status: 'pending',
      live: true,
      requestedBy: actorUserId,
    });
  } catch (err) {
    if ((err as { code?: number }).code === 11000) throw new ApiError(409, `Overtime for ${ymd(day)} has already been recorded`);
    throw err;
  }
  logAudit({ userId: actorUserId, action: 'hr.overtime.claim', resourceType: 'employee', resourceId: String(employee._id), meta: { overtimeId: String(claim._id), workDate: ymd(day), minutes, compensation } });

  const what = `${hoursText(minutes)} on ${ymd(day)}${label ? ` (${label})` : ''}${compensation === 'comp_off' ? `, as ${compOffDays} comp-off day(s)` : ''}`;
  if (await isApprovalChainEnabled(orgId, 'overtime')) {
    try {
      await submitForApproval(orgId, 'overtime', String(claim._id), actorUserId);
    } catch (err) {
      // No claim without someone to approve it: undo, so the day can be recorded again later.
      await HrmsOvertime.deleteOne({ _id: claim._id });
      throw err;
    }
  } else {
    const { ids, manager } = await approverIds(employee, actorUserId);
    await Promise.all(
      ids.map((userId) =>
        notifyUser({ userId, eventKey: 'approval_requested', title: `Overtime: ${employee.name}`, body: what, link: userId === manager ? '/me?tab=team' : '/hrms/attendance?tab=overtime' }).catch(
          () => undefined
        )
      )
    );
  }
  return HrmsOvertime.findById(claim._id).populate('employeeId', POPULATE).lean();
}

type Decision = 'approved' | 'rejected' | 'cancelled';
const MOVES: Record<OvertimeStatus, Decision[]> = {
  pending: ['approved', 'rejected', 'cancelled'],
  // Approved overtime can be cancelled while it is unpaid and, for comp-off, none of the day is used.
  approved: ['cancelled'],
  rejected: [],
  cancelled: [],
  paid: [],
};

/** Approve, reject or cancel. With the overtime chain on, approve and reject act on the chain. */
export async function decideOvertime(
  workspaceId: string | null | undefined,
  id: string,
  status: Decision,
  actor: { userId: string; permissions?: string[] },
  opts: { reach?: Reach; onlyPending?: boolean } = {}
) {
  const orgId = requireWorkspaceId(workspaceId);
  if (!['approved', 'rejected', 'cancelled'].includes(status)) throw new ApiError(400, 'Status must be approved, rejected or cancelled');
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Overtime not found');
  const claim = await HrmsOvertime.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) }).select('employeeId status').lean();
  if (!claim || !reaches(opts.reach ?? null, claim.employeeId)) throw new ApiError(404, 'Overtime not found');
  if (claim.status === 'pending' && (await isApprovalChainEnabled(orgId, 'overtime'))) {
    if (status === 'cancelled') {
      await cancelForRecord(orgId, 'overtime', id, actor.userId, 'Overtime cancelled');
    } else {
      await decideForRecord(orgId, 'overtime', id, actor, status === 'approved' ? 'approve' : 'reject');
      return HrmsOvertime.findById(id).populate('employeeId', POPULATE).lean();
    }
  }
  return applyOvertimeDecision(id, orgId, status, actor.userId, opts.onlyPending ?? false);
}

/** Write a decision. Used directly by the approval engine. */
export async function applyOvertimeDecision(id: string, workspaceId: string | null | undefined, status: Decision, userId: string, onlyPending = false) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const claim = await HrmsOvertime.findOne({ _id: id, taskflowOrganizationId: orgOid }).lean();
  if (!claim) throw new ApiError(404, 'Overtime not found');
  const employee = await HrmsEmployee.findById(claim.employeeId).select('name userId').lean();
  if (status !== 'cancelled') {
    if (employee?.userId && String(employee.userId) === userId) throw new ApiError(403, 'You cannot approve or reject your own overtime');
    if (String(claim.requestedBy) === userId) throw new ApiError(403, 'You cannot approve or reject overtime you recorded');
  }
  const from = (onlyPending ? ['pending'] : (Object.keys(MOVES) as OvertimeStatus[]).filter((k) => MOVES[k].includes(status))) as OvertimeStatus[];
  if (!from.includes(claim.status)) {
    throw new ApiError(409, claim.status === 'paid' ? 'This overtime has been paid and can no longer change' : `This overtime is already ${claim.status} and can't be ${status}`);
  }
  const $set: Record<string, unknown> = { status, decidedBy: userId, decidedAt: new Date() };
  const filter: Record<string, unknown> = { _id: claim._id, status: claim.status };

  if (status === 'approved') {
    const settings = await overtimeSettings(orgOid);
    $set.rate = claim.dayKind === 'working' ? settings.rate : settings.offDayRate;
  } else {
    $set.live = false;
  }
  if (claim.status === 'approved' && status === 'cancelled') {
    // Unpaid only: a draft run that holds it lets go (recalculate the draft); a finalized run keeps it.
    if (claim.payrollRunId) {
      const run = await HrmsPayrollRun.findById(claim.payrollRunId).select('status period').lean();
      if (run && run.status !== 'draft') throw new ApiError(409, `This overtime is in the ${run.period} payroll, which is ${run.status}`);
    }
    $set.payrollRunId = null;
    filter.payrollRunId = claim.payrollRunId ?? null;
  }

  // Comp-off instead of pay: the approved overtime becomes an earned comp-off day.
  let compOffId: Oid | null = null;
  if (status === 'approved' && claim.compensation === 'comp_off') {
    const type = await compOffType(orgOid);
    if (!type) throw new ApiError(400, 'Comp-off is not set up any more, so this overtime cannot be approved as comp-off');
    const expiresOn = expiryFor(claim.workDate, type.compOffExpiryDays);
    if (expiresOn && expiresOn <= localToday()) throw new ApiError(409, `Comp-off for ${ymd(claim.workDate)} would already have expired`);
    try {
      const lot = await HrmsCompOff.create({
        taskflowOrganizationId: orgOid,
        employeeId: claim.employeeId,
        workDate: claim.workDate,
        dayLabel: `Overtime, ${hoursText(claim.minutes)}`,
        attendanceId: claim.attendanceId,
        days: claim.compOffDays ?? 1,
        reason: claim.reason,
        status: 'approved',
        live: true,
        requestedBy: claim.requestedBy,
        decidedBy: userId,
        decidedAt: new Date(),
        leaveTypeId: type._id,
        expiresOn,
        remaining: claim.compOffDays ?? 1,
      });
      compOffId = lot._id;
      $set.compOffId = lot._id;
    } catch (err) {
      if ((err as { code?: number }).code === 11000) throw new ApiError(409, `Comp-off has already been claimed for ${ymd(claim.workDate)}`);
      throw err;
    }
  }
  if (claim.status === 'approved' && status === 'cancelled' && claim.compOffId) {
    const undone = await HrmsCompOff.updateOne(
      { _id: claim.compOffId, status: 'approved', remaining: claim.compOffDays ?? 1 },
      { $set: { status: 'cancelled', live: false, decidedBy: userId, decidedAt: new Date() } }
    );
    if (!undone.modifiedCount) throw new ApiError(409, 'Some of the comp-off earned for this overtime has been taken as leave. Cancel that leave first.');
  }

  const won = await HrmsOvertime.updateOne(filter, { $set });
  if (!won.modifiedCount) {
    if (compOffId) await HrmsCompOff.deleteOne({ _id: compOffId });
    throw new ApiError(409, 'This overtime has just been changed by someone else');
  }
  // Attendance shows the approved overtime for the day.
  await HrmsAttendance.updateOne({ _id: claim.attendanceId }, { $set: { overtimeMinutes: status === 'approved' ? claim.minutes : 0 } });
  logAudit({ userId, action: `hr.overtime.${status}`, resourceType: 'employee', resourceId: String(claim.employeeId), meta: { overtimeId: id, workDate: ymd(claim.workDate), minutes: claim.minutes, compensation: claim.compensation } });
  if (employee?.userId && String(employee.userId) !== userId && status !== 'cancelled') {
    void notifyUser({
      userId: String(employee.userId),
      eventKey: 'approval_decided',
      title: `Overtime ${status}`,
      body: `${hoursText(claim.minutes)} on ${ymd(claim.workDate)}`,
      link: '/me?tab=attendance',
    }).catch(() => undefined);
  }
  return HrmsOvertime.findById(claim._id).populate('employeeId', POPULATE).lean();
}

// ── Payroll ─────────────────────────────────────────────────────────────────

export type OvertimeLine = { overtimeId: Oid; workDate: Date; minutes: number; rate: number; hourly: number; amount: number };

/**
 * Hold approved, unpaid overtime (to be paid, worked before the period ends) of the people in this draft run, and
 * let go of what it held that no longer applies. Another draft's overtime is left alone, so it is paid once.
 */
export async function holdOvertimeForRun(
  orgOid: Oid,
  runId: Oid,
  employees: Array<{ _id: unknown; annualCtc?: number | null; hourlyCostRate?: number | null }>,
  periodEnd: Date
): Promise<Map<string, OvertimeLine[]>> {
  const ids = employees.map((e) => e._id as Oid);
  await HrmsOvertime.updateMany(
    { taskflowOrganizationId: orgOid, payrollRunId: runId, status: 'approved', $or: [{ employeeId: { $nin: ids } }, { compensation: { $ne: 'pay' } }, { workDate: { $gte: periodEnd } }] },
    { $set: { payrollRunId: null } }
  );
  await HrmsOvertime.updateMany(
    { taskflowOrganizationId: orgOid, status: 'approved', compensation: 'pay', employeeId: { $in: ids }, payrollRunId: null, workDate: { $lt: periodEnd } },
    { $set: { payrollRunId: runId } }
  );
  const held = await HrmsOvertime.find({ taskflowOrganizationId: orgOid, payrollRunId: runId, status: 'approved' }).sort({ workDate: 1 }).lean();
  const settings = await overtimeSettings(orgOid);
  const byId = new Map(employees.map((e) => [String(e._id), e]));
  const out = new Map<string, OvertimeLine[]>();
  for (const o of held) {
    const e = byId.get(String(o.employeeId));
    if (!e) continue;
    const hourly = hourlyPay(e, settings);
    const rate = o.rate ?? (o.dayKind === 'working' ? settings.rate : settings.offDayRate);
    const line = { overtimeId: o._id, workDate: o.workDate, minutes: o.minutes, rate, hourly, amount: overtimePay(o.minutes, hourly, rate) };
    out.set(String(o.employeeId), [...(out.get(String(o.employeeId)) ?? []), line]);
  }
  return out;
}

/** Payslip earnings for overtime lines: one per rate, e.g. "Overtime 6h 30m at 1.5×". */
export function overtimeEarnings(lines: OvertimeLine[]): Array<{ name: string; amount: number; kind: 'earning' }> {
  const byRate = new Map<number, { minutes: number; amount: number }>();
  for (const l of lines) {
    const t = byRate.get(l.rate) ?? { minutes: 0, amount: 0 };
    byRate.set(l.rate, { minutes: t.minutes + l.minutes, amount: round2(t.amount + l.amount) });
  }
  return [...byRate].map(([rate, t]) => ({ name: `Overtime ${hoursText(t.minutes)} at ${rate}×`, amount: t.amount, kind: 'earning' as const }));
}

/** Before finalizing: the overtime the payslips pay must still be exactly what the run holds. */
export async function assertOvertimeUnchanged(run: { _id: unknown; payslips: Array<{ overtime?: Array<{ overtimeId?: unknown }> | null }> }) {
  const listed = run.payslips.flatMap((p) => (p.overtime ?? []).map((o) => String(o.overtimeId)));
  const held = (await HrmsOvertime.find({ payrollRunId: run._id, status: 'approved' }).select('_id').lean()).map((o) => String(o._id));
  const same = listed.length === held.length && listed.every((id) => held.includes(id));
  if (!same) throw new ApiError(409, 'Overtime changed since this draft was calculated. Recalculate the draft, then finalize.');
}

/** When the run is paid: its overtime is paid, at what the payslips said. */
export async function markOvertimePaid(run: { _id: unknown; payslips: Array<{ currency?: string | null; overtime?: Array<{ overtimeId?: unknown; amount?: number | null }> | null }> }) {
  const now = new Date();
  await Promise.all(
    run.payslips.flatMap((p) =>
      (p.overtime ?? []).map((o) =>
        HrmsOvertime.updateOne({ _id: o.overtimeId, payrollRunId: run._id, status: 'approved' }, { $set: { status: 'paid', amount: o.amount ?? 0, currency: p.currency ?? undefined, paidAt: now } })
      )
    )
  );
}
