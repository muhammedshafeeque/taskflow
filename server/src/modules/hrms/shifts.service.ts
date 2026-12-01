/**
 * Shifts and rosters (AUT-56). HR defines shifts (hours, break, working weekdays) and gives them to people or whole
 * teams for a date range. Who works which day is worked out by shiftCalendar; leave, loss of pay, comp-off, payroll
 * proration and attendance hours all read it. Every change is audited.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { logAudit } from '../auditLogs/logAudit';
import { ResourceTeam } from '../resources/models/resourceTeam.model';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsHoliday } from './models/hrmsPolicy.model';
import { HrmsLeaveRequest } from './models/hrmsLeaveRequest.model';
import { HrmsShift, HrmsShiftAssignment, type IHrmsShift } from './models/hrmsShift.model';
import { attendanceDay, localToday } from './attendanceDay';
import { calendarDay } from './lossOfPay';
import { loadShiftCalendar, shiftMinutes } from './shiftCalendar';
import { type Reach, assertReaches, employeeFilter, reaches } from './dataScope';

type Oid = mongoose.Types.ObjectId;
const DAY = 86_400_000;
const HALF = 12 * 3_600_000;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const COLOR = /^#[0-9a-fA-F]{6}$/;
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const oid = (id: unknown) => new mongoose.Types.ObjectId(String(id));
const str = (v: unknown) => (v === undefined || v === null ? '' : String(v).trim());

// ── Shifts ──────────────────────────────────────────────────────────────────

type ShiftFields = Pick<IHrmsShift, 'name' | 'startTime' | 'endTime' | 'breakMinutes' | 'crossesMidnight' | 'workingDays' | 'color' | 'active'>;

/** Checks a shift as it would be saved. A shift whose end is not after its start crosses midnight. */
export function shiftFields(input: Record<string, unknown>, current?: Partial<ShiftFields>): ShiftFields {
  const pick = <K extends keyof ShiftFields>(k: K): unknown => (input[k] !== undefined ? input[k] : current?.[k]);
  const name = str(pick('name'));
  if (!name) throw new ApiError(400, 'Give the shift a name');
  if (name.length > 80) throw new ApiError(400, 'Shift names can be up to 80 characters');
  const startTime = str(pick('startTime'));
  const endTime = str(pick('endTime'));
  if (!TIME.test(startTime) || !TIME.test(endTime)) throw new ApiError(400, 'Start and end times must be 24-hour times such as 09:00');
  if (startTime === endTime) throw new ApiError(400, 'A shift must end at a different time from when it starts');
  const crossesMidnight = endTime < startTime;
  if (input.crossesMidnight !== undefined && Boolean(input.crossesMidnight) !== crossesMidnight) {
    throw new ApiError(400, crossesMidnight ? 'This shift ends before it starts, so it crosses midnight' : 'A shift that crosses midnight must end before its start time');
  }
  const breakMinutes = Number(pick('breakMinutes') ?? 0);
  if (!Number.isInteger(breakMinutes) || breakMinutes < 0) throw new ApiError(400, 'The break must be a whole number of minutes');
  if (shiftMinutes({ startTime, endTime, breakMinutes: 0 }) <= breakMinutes) throw new ApiError(400, 'The break must be shorter than the shift');
  const rawDays = pick('workingDays');
  if (!Array.isArray(rawDays)) throw new ApiError(400, 'Choose the weekdays this shift is worked');
  const workingDays = [...new Set(rawDays.map(Number))].sort((a, b) => a - b);
  if (!workingDays.length) throw new ApiError(400, 'Choose at least one working day');
  if (workingDays.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) throw new ApiError(400, 'Working days are weekdays 0 (Sunday) to 6 (Saturday)');
  const color = str(pick('color')) || undefined;
  if (color && !COLOR.test(color)) throw new ApiError(400, 'Colour must be a hex colour such as #2563eb');
  const active = pick('active') === undefined ? true : Boolean(pick('active'));
  return { name, startTime, endTime, breakMinutes, crossesMidnight, workingDays, color, active };
}

const duplicateName = (err: unknown) => (err as { code?: number })?.code === 11000;

export async function listShifts(workspaceId: string | null | undefined, includeInactive = false) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const shifts = await HrmsShift.find({ taskflowOrganizationId: orgOid, ...(includeInactive ? {} : { active: true }) }).sort({ active: -1, name: 1 }).lean();
  const counts = await HrmsShiftAssignment.aggregate<{ _id: Oid; n: number }>([
    { $match: { taskflowOrganizationId: orgOid, shiftId: { $in: shifts.map((s) => s._id) } } },
    { $group: { _id: '$shiftId', n: { $sum: 1 } } },
  ]);
  const used = new Map(counts.map((c) => [String(c._id), c.n]));
  return shifts.map((s) => ({ ...s, minutes: shiftMinutes(s), assignments: used.get(String(s._id)) ?? 0 }));
}

export async function createShift(workspaceId: string | null | undefined, input: Record<string, unknown>, actorId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const fields = shiftFields(input);
  try {
    const shift = await HrmsShift.create({ taskflowOrganizationId: orgOid, ...fields });
    logAudit({ userId: actorId, action: 'hr.shift.create', resourceType: 'hr_shift', resourceId: String(shift._id), meta: { ...fields } });
    return shift.toObject();
  } catch (err) {
    if (duplicateName(err)) throw new ApiError(409, `There is already a shift called ${fields.name}`);
    throw err;
  }
}

export async function updateShift(workspaceId: string | null | undefined, id: string, input: Record<string, unknown>, actorId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Shift not found');
  const shift = await HrmsShift.findOne({ _id: id, taskflowOrganizationId: orgOid });
  if (!shift) throw new ApiError(404, 'Shift not found');
  const before = shiftFields({}, shift.toObject());
  const after = shiftFields(input, before);
  const changes = Object.fromEntries(
    (Object.keys(after) as (keyof ShiftFields)[]).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k])).map((k) => [k, { from: before[k] ?? null, to: after[k] ?? null }])
  );
  if (!Object.keys(changes).length) return shift.toObject();
  shift.set(after);
  try {
    await shift.save();
  } catch (err) {
    if (duplicateName(err)) throw new ApiError(409, `There is already a shift called ${after.name}`);
    throw err;
  }
  logAudit({ userId: actorId, action: 'hr.shift.update', resourceType: 'hr_shift', resourceId: id, meta: { name: after.name, changes } });
  return shift.toObject();
}

/** A shift nobody was ever given is deleted; one with assignments is retired, so past rosters keep their hours. */
export async function deleteShift(workspaceId: string | null | undefined, id: string, actorId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Shift not found');
  const shift = await HrmsShift.findOne({ _id: id, taskflowOrganizationId: orgOid });
  if (!shift) throw new ApiError(404, 'Shift not found');
  const today = localToday();
  if (await HrmsShiftAssignment.exists({ taskflowOrganizationId: orgOid, shiftId: shift._id, $or: [{ endDate: null }, { endDate: { $gte: today } }] })) {
    throw new ApiError(409, `${shift.name} is still given to people from today on. End or move those assignments first.`);
  }
  if (await HrmsShiftAssignment.exists({ taskflowOrganizationId: orgOid, shiftId: shift._id })) {
    shift.active = false;
    await shift.save();
    logAudit({ userId: actorId, action: 'hr.shift.retire', resourceType: 'hr_shift', resourceId: id, meta: { name: shift.name } });
    return { retired: true, deleted: false };
  }
  await shift.deleteOne();
  logAudit({ userId: actorId, action: 'hr.shift.delete', resourceType: 'hr_shift', resourceId: id, meta: { name: shift.name } });
  return { retired: false, deleted: true };
}

// ── Assignments ─────────────────────────────────────────────────────────────

/** Accounts of the team's members that have an HR record, to check against the editor's reach. */
async function teamEmployees(orgOid: Oid, teamId: unknown) {
  if (!mongoose.isValidObjectId(String(teamId))) throw new ApiError(404, 'Team not found');
  const team = await ResourceTeam.findOne({ _id: teamId, taskflowOrganizationId: orgOid }).select('name memberIds').lean();
  if (!team) throw new ApiError(404, 'Team not found');
  const employees = await HrmsEmployee.find({ taskflowOrganizationId: orgOid, userId: { $in: team.memberIds ?? [] } }).select('_id').lean();
  return { team, employeeIds: employees.map((e) => String(e._id)) };
}

/** A team shift changes the days of everyone in it, so the editor must reach every member with an HR record. */
async function assertReachesTarget(orgOid: Oid, target: { employeeId?: unknown; teamId?: unknown }, reach: Reach) {
  if (target.employeeId) {
    assertReaches(reach, target.employeeId);
    return;
  }
  const { employeeIds } = await teamEmployees(orgOid, target.teamId);
  if (!employeeIds.every((id) => reaches(reach, id))) throw new ApiError(403, 'This team includes people your HR access does not reach');
}

function optionalDay(v: unknown, label: string): Date | null {
  if (v === undefined || v === null || v === '') return null;
  try {
    return attendanceDay(v);
  } catch {
    throw new ApiError(400, `${label} must be a date such as 2026-12-02`);
  }
}

const describe = (a: { shiftId: unknown; employeeId?: unknown; teamId?: unknown; startDate: Date; endDate?: Date | null; note?: string }) => ({
  shiftId: String(a.shiftId),
  employeeId: a.employeeId ? String(a.employeeId) : null,
  teamId: a.teamId ? String(a.teamId) : null,
  startDate: ymd(new Date(a.startDate)),
  endDate: a.endDate ? ymd(new Date(a.endDate)) : null,
  note: a.note ?? null,
});

function auditTarget(a: { employeeId?: unknown; teamId?: unknown }) {
  return a.employeeId ? { resourceType: 'employee', resourceId: String(a.employeeId) } : { resourceType: 'resource_team', resourceId: String(a.teamId) };
}

export async function listAssignments(
  workspaceId: string | null | undefined,
  query: { employeeId?: string; teamId?: string; shiftId?: string; from?: string; to?: string } = {},
  reach: Reach = null
) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid };
  if (query.employeeId) {
    if (!reaches(reach, query.employeeId)) return [];
    filter.employeeId = oid(query.employeeId);
  } else if (query.teamId) {
    if (!mongoose.isValidObjectId(query.teamId)) return [];
    filter.teamId = oid(query.teamId);
  }
  if (query.shiftId && mongoose.isValidObjectId(query.shiftId)) filter.shiftId = oid(query.shiftId);
  const from = optionalDay(query.from, 'From');
  const to = optionalDay(query.to, 'To');
  const and: Record<string, unknown>[] = [];
  if (to) and.push({ startDate: { $lte: to } });
  if (from) and.push({ $or: [{ endDate: null }, { endDate: { $gte: from } }] });
  if (reach !== null) {
    // Scoped readers see assignments of people they reach and of teams with someone they reach.
    const teams = await ResourceTeam.find({ taskflowOrganizationId: orgOid, memberIds: { $in: [...reach.userIds].map(oid) } }).distinct('_id');
    and.push({ $or: [employeeFilter(reach, 'employeeId'), { teamId: { $in: teams } }] });
  }
  if (and.length) filter.$and = and;
  return HrmsShiftAssignment.find(filter)
    .populate('shiftId', 'name startTime endTime breakMinutes crossesMidnight workingDays color active')
    .populate('employeeId', 'name employeeCode department')
    .populate('teamId', 'name')
    .sort({ startDate: -1, createdAt: -1 })
    .limit(500)
    .lean();
}

async function checkedAssignment(orgOid: Oid, input: Record<string, unknown>, current?: { shiftId: unknown; startDate: Date; endDate?: Date | null; note?: string }) {
  const shiftId = input.shiftId !== undefined ? input.shiftId : current?.shiftId;
  if (!shiftId || !mongoose.isValidObjectId(String(shiftId))) throw new ApiError(400, 'Choose a shift');
  const shift = await HrmsShift.findOne({ _id: shiftId, taskflowOrganizationId: orgOid }).lean();
  if (!shift) throw new ApiError(400, 'Choose a shift');
  // Retired shifts stay on past assignments but are not handed out again.
  if (!shift.active && String(shiftId) !== String(current?.shiftId ?? '')) throw new ApiError(400, `${shift.name} is retired`);
  const startDate = input.startDate !== undefined ? optionalDay(input.startDate, 'Start date') : current?.startDate ?? null;
  if (!startDate) throw new ApiError(400, 'Choose the first day of the shift');
  const endDate = input.endDate !== undefined ? optionalDay(input.endDate, 'End date') : current?.endDate ?? null;
  if (endDate && endDate < startDate) throw new ApiError(400, 'The last day cannot be before the first day');
  const note = input.note !== undefined ? str(input.note).slice(0, 300) || undefined : current?.note;
  return { shift, shiftId: shift._id, startDate, endDate, note };
}

export async function createAssignment(workspaceId: string | null | undefined, input: Record<string, unknown>, actorId: string, reach: Reach = null) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const employeeId = str(input.employeeId);
  const teamId = str(input.teamId);
  if (Boolean(employeeId) === Boolean(teamId)) throw new ApiError(400, 'Give the shift to one person or one team');
  if (employeeId) {
    if (!mongoose.isValidObjectId(employeeId)) throw new ApiError(404, 'Employee not found');
    assertReaches(reach, employeeId);
    const employee = await HrmsEmployee.findOne({ _id: employeeId, taskflowOrganizationId: orgOid }).select('status').lean();
    if (!employee) throw new ApiError(404, 'Employee not found');
    if (employee.status === 'terminated') throw new ApiError(400, 'This person has left');
  } else {
    await assertReachesTarget(orgOid, { teamId }, reach);
  }
  const fields = await checkedAssignment(orgOid, input);
  const a = await HrmsShiftAssignment.create({
    taskflowOrganizationId: orgOid,
    shiftId: fields.shiftId,
    employeeId: employeeId ? oid(employeeId) : null,
    teamId: teamId ? oid(teamId) : null,
    startDate: fields.startDate,
    endDate: fields.endDate,
    note: fields.note,
    createdBy: oid(actorId),
  });
  logAudit({ userId: actorId, action: 'hr.shift.assign', ...auditTarget(a), meta: { assignmentId: String(a._id), shift: fields.shift.name, ...describe(a) } });
  return a.toObject();
}

export async function updateAssignment(workspaceId: string | null | undefined, id: string, input: Record<string, unknown>, actorId: string, reach: Reach = null) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Shift assignment not found');
  const a = await HrmsShiftAssignment.findOne({ _id: id, taskflowOrganizationId: orgOid });
  if (!a) throw new ApiError(404, 'Shift assignment not found');
  await assertReachesTarget(orgOid, a, reach);
  const before = describe(a);
  const fields = await checkedAssignment(orgOid, input, a);
  a.set({ shiftId: fields.shiftId, startDate: fields.startDate, endDate: fields.endDate, note: fields.note });
  const after = describe(a);
  const changes = Object.fromEntries(
    (Object.keys(after) as (keyof typeof after)[]).filter((k) => before[k] !== after[k]).map((k) => [k, { from: before[k], to: after[k] }])
  );
  if (!Object.keys(changes).length) return a.toObject();
  await a.save();
  logAudit({ userId: actorId, action: 'hr.shift.assignment_update', ...auditTarget(a), meta: { assignmentId: id, shift: fields.shift.name, changes } });
  return a.toObject();
}

export async function deleteAssignment(workspaceId: string | null | undefined, id: string, actorId: string, reach: Reach = null) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Shift assignment not found');
  const a = await HrmsShiftAssignment.findOne({ _id: id, taskflowOrganizationId: orgOid });
  if (!a) throw new ApiError(404, 'Shift assignment not found');
  await assertReachesTarget(orgOid, a, reach);
  await a.deleteOne();
  logAudit({ userId: actorId, action: 'hr.shift.unassign', ...auditTarget(a), meta: { assignmentId: id, ...describe(a) } });
  return { ok: true };
}

/** Teams to give a shift to or filter the roster by (Resources → Teams), with how many members they have. */
export async function listShiftTeams(workspaceId: string | null | undefined) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const teams = await ResourceTeam.find({ taskflowOrganizationId: orgOid }).select('name color memberIds').sort({ name: 1 }).lean();
  return teams.map((t) => ({ _id: String(t._id), name: t.name, color: t.color, members: (t.memberIds ?? []).length }));
}

// ── Roster ──────────────────────────────────────────────────────────────────

export interface RosterCell {
  date: string;
  shiftId: string | null;
  source: 'person' | 'team' | 'company';
  assignmentId: string | null;
  off: boolean;
  holiday?: string;
  leave?: { type: string; halfDay: boolean };
}

/** Day by day plans for these employees: their shift, day off, mandatory holiday or approved leave. */
async function plans(orgOid: Oid, employees: { _id: unknown; location?: string | null; joinedDate?: Date; exitDate?: Date | null }[], from: Date, days: number) {
  const to = new Date(from.getTime() + (days - 1) * DAY);
  const ids = employees.map((e) => e._id);
  const [calendar, holidays, leaves] = await Promise.all([
    loadShiftCalendar(orgOid, ids, from, to),
    HrmsHoliday.find({ taskflowOrganizationId: orgOid, optional: false, date: { $gte: new Date(from.getTime() - HALF), $lt: new Date(to.getTime() + DAY + HALF) } }).select('name date location').lean(),
    HrmsLeaveRequest.find({
      taskflowOrganizationId: orgOid,
      employeeId: { $in: ids },
      status: 'approved',
      startDate: { $lt: new Date(to.getTime() + DAY + HALF) },
      endDate: { $gte: new Date(from.getTime() - HALF) },
    })
      .populate('leaveTypeId', 'name')
      .select('employeeId startDate endDate halfDay type leaveTypeId')
      .lean(),
  ]);
  const dates = Array.from({ length: days }, (_, i) => ymd(new Date(from.getTime() + i * DAY)));
  const rows = employees.map((e) => {
    const id = String(e._id);
    const theirLeave = leaves.filter((l) => String(l.employeeId) === id);
    const cells: RosterCell[] = dates.map((date) => {
      const plan = calendar.dayPlan(id, date);
      const holiday = holidays.find((h) => calendarDay(h.date) === date && (!h.location || h.location === (e.location ?? '')));
      const leave = theirLeave.find((l) => calendarDay(l.startDate) <= date && calendarDay(l.endDate) >= date);
      const leaveName = (leave?.leaveTypeId as { name?: string } | null | undefined)?.name ?? leave?.type ?? 'Leave';
      return {
        date,
        shiftId: plan.shift ? String(plan.shift._id) : null,
        source: plan.source,
        assignmentId: plan.assignmentId,
        off: plan.off,
        ...(holiday ? { holiday: holiday.name } : {}),
        ...(leave && !plan.off && !holiday ? { leave: { type: leaveName, halfDay: Boolean(leave.halfDay) } } : {}),
      };
    });
    return { employeeId: id, cells };
  });
  const shiftIds = new Set(rows.flatMap((r) => r.cells.map((c) => c.shiftId).filter(Boolean) as string[]));
  const shifts = (await HrmsShift.find({ _id: { $in: [...shiftIds].map(oid) } }).lean()).map((s) => ({ ...s, minutes: shiftMinutes(s) }));
  return { dates, rows, shifts, weekendDays: calendar.weekendDays };
}

const MAX_DAYS = 42;

function rangeOf(query: { from?: string; days?: string | number }) {
  const from = optionalDay(query.from, 'From') ?? localToday();
  const days = query.days === undefined || query.days === '' ? 7 : Number(query.days);
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) throw new ApiError(400, `Show between 1 and ${MAX_DAYS} days`);
  return { from, days };
}

/** Who works when, for everyone the viewer reaches (optionally one team or department), from a day for N days. */
export async function roster(
  workspaceId: string | null | undefined,
  query: { from?: string; days?: string | number; teamId?: string; department?: string; search?: string } = {},
  reach: Reach = null
) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const { from, days } = rangeOf(query);
  const to = new Date(from.getTime() + (days - 1) * DAY);
  const filter: Record<string, unknown> = {
    taskflowOrganizationId: orgOid,
    ...employeeFilter(reach),
    joinedDate: { $lt: new Date(to.getTime() + DAY + HALF) },
    $or: [{ exitDate: null }, { exitDate: { $gte: new Date(from.getTime() - HALF) } }],
    status: { $ne: 'terminated' },
  };
  if (query.teamId) {
    if (!mongoose.isValidObjectId(query.teamId)) throw new ApiError(404, 'Team not found');
    const team = await ResourceTeam.findOne({ _id: query.teamId, taskflowOrganizationId: orgOid }).select('memberIds').lean();
    if (!team) throw new ApiError(404, 'Team not found');
    filter.userId = { $in: team.memberIds ?? [] };
  }
  if (query.department) filter.department = String(query.department);
  if (query.search) filter.name = { $regex: String(query.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
  const employees = await HrmsEmployee.find(filter).select('name employeeCode department designation location joinedDate exitDate userId').sort({ department: 1, name: 1 }).limit(300).lean();
  const result = await plans(orgOid, employees, from, days);
  const byId = new Map(employees.map((e) => [String(e._id), e]));
  return {
    ...result,
    rows: result.rows.map((r) => {
      const e = byId.get(r.employeeId)!;
      return { ...r, employee: { _id: r.employeeId, name: e.name, employeeCode: e.employeeCode, department: e.department, designation: e.designation } };
    }),
  };
}

/** Someone's own shifts on Me: the days ahead and the assignments that cover them. */
export async function myShifts(workspaceId: string | null | undefined, employee: { _id: unknown; location?: string | null }, query: { from?: string; days?: string | number } = {}) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const { from, days } = rangeOf({ days: 14, ...query });
  const result = await plans(orgOid, [employee], from, days);
  return { dates: result.dates, cells: result.rows[0]?.cells ?? [], shifts: result.shifts, weekendDays: result.weekendDays };
}

/** Default hours worked for a present day: the person's shift length, else 8. */
export async function defaultHoursFor(orgOid: Oid, employeeIds: unknown[], day: Date): Promise<Map<string, number>> {
  const calendar = await loadShiftCalendar(orgOid, employeeIds, day, day);
  return new Map(
    employeeIds.map((id) => {
      const shift = calendar.dayPlan(id, day).shift;
      return [String(id), shift ? Math.round((shiftMinutes(shift) / 60) * 100) / 100 : 8];
    })
  );
}
