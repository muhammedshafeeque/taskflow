/**
 * Whose working days are which (AUT-56). A person's own shift assignment for a day beats their team's, which beats
 * the company weekend (HR settings). Among assignments at the same level, the one that started last wins.
 * Holidays are not decided here: callers keep skipping them as before.
 */
import mongoose from 'mongoose';
import { HrmsSettings } from './models/hrmsPolicy.model';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsShift, HrmsShiftAssignment, type IHrmsShift, type IHrmsShiftAssignment } from './models/hrmsShift.model';
import { ResourceTeam } from '../resources/models/resourceTeam.model';

type Oid = mongoose.Types.ObjectId;
export type ShiftSource = 'person' | 'team' | 'company';
export type ShiftInfo = Pick<IHrmsShift, '_id' | 'name' | 'startTime' | 'endTime' | 'breakMinutes' | 'crossesMidnight' | 'workingDays' | 'color'>;
export interface DayPlan {
  shift: ShiftInfo | null;
  source: ShiftSource;
  assignmentId: string | null;
  /** Not a working day: off on their shift, or a company weekend day when they have no shift. */
  off: boolean;
}
export interface ShiftCalendar {
  weekendDays: number[];
  dayPlan(employeeId: unknown, day: Date | string): DayPlan;
  isOffDay(employeeId: unknown, day: Date | string): boolean;
}

const key = (d: Date | string) => (typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10));
const weekday = (k: string) => new Date(`${k}T00:00:00Z`).getUTCDay();
const covers = (a: Pick<IHrmsShiftAssignment, 'startDate' | 'endDate'>, k: string) => key(a.startDate) <= k && (!a.endDate || key(a.endDate) >= k);
const latestFirst = (a: IHrmsShiftAssignment, b: IHrmsShiftAssignment) => +new Date(b.startDate) - +new Date(a.startDate) || +new Date(b.createdAt) - +new Date(a.createdAt);

/** Paid working time of a shift in minutes (end − start − break, across midnight when it crosses). */
export function shiftMinutes(s: Pick<IHrmsShift, 'startTime' | 'endTime' | 'breakMinutes'>): number {
  const mins = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  let span = mins(s.endTime) - mins(s.startTime);
  if (span <= 0) span += 24 * 60;
  return Math.max(0, span - (s.breakMinutes ?? 0));
}

/** The shift calendar for these employees between two HR days (inclusive). */
export async function loadShiftCalendar(orgOid: Oid, employeeIds: unknown[], from: Date, to: Date): Promise<ShiftCalendar> {
  const ids = [...new Set(employeeIds.map(String))].filter((id) => mongoose.isValidObjectId(id)).map((id) => new mongoose.Types.ObjectId(id));
  const [settings, employees] = await Promise.all([
    HrmsSettings.findOne({ taskflowOrganizationId: orgOid }).select('weekendDays').lean(),
    HrmsEmployee.find({ _id: { $in: ids }, taskflowOrganizationId: orgOid }).select('userId').lean(),
  ]);
  const weekendDays = settings?.weekendDays ?? [0, 6];
  const userOf = new Map(employees.filter((e) => e.userId).map((e) => [String(e._id), String(e.userId)]));
  const teams = userOf.size
    ? await ResourceTeam.find({ taskflowOrganizationId: orgOid, memberIds: { $in: [...userOf.values()].map((u) => new mongoose.Types.ObjectId(u)) } }).select('memberIds').lean()
    : [];
  const assignments = ids.length
    ? await HrmsShiftAssignment.find({
        taskflowOrganizationId: orgOid,
        $and: [
          { $or: [{ employeeId: { $in: ids } }, ...(teams.length ? [{ teamId: { $in: teams.map((t) => t._id) } }] : [])] },
          { startDate: { $lte: to } },
          { $or: [{ endDate: null }, { endDate: { $gte: from } }] },
        ],
      }).lean()
    : [];
  const shifts = new Map(
    (await HrmsShift.find({ _id: { $in: [...new Set(assignments.map((a) => String(a.shiftId)))] } }).select('name startTime endTime breakMinutes crossesMidnight workingDays color').lean()).map((s) => [String(s._id), s as ShiftInfo])
  );
  const own = new Map<string, IHrmsShiftAssignment[]>();
  const viaTeams = new Map<string, IHrmsShiftAssignment[]>();
  for (const a of assignments) {
    if (a.employeeId) own.set(String(a.employeeId), [...(own.get(String(a.employeeId)) ?? []), a as IHrmsShiftAssignment]);
  }
  for (const [employeeId, userId] of userOf) {
    const teamIds = new Set(teams.filter((t) => t.memberIds.some((m) => String(m) === userId)).map((t) => String(t._id)));
    viaTeams.set(employeeId, assignments.filter((a) => a.teamId && teamIds.has(String(a.teamId))) as IHrmsShiftAssignment[]);
  }
  for (const list of [...own.values(), ...viaTeams.values()]) list.sort(latestFirst);

  const dayPlan = (employeeId: unknown, day: Date | string): DayPlan => {
    const k = key(day);
    for (const [source, list] of [['person', own.get(String(employeeId))], ['team', viaTeams.get(String(employeeId))]] as const) {
      const a = list?.find((x) => covers(x, k));
      const shift = a ? shifts.get(String(a.shiftId)) : undefined;
      if (a && shift) return { shift, source, assignmentId: String(a._id), off: !shift.workingDays.includes(weekday(k)) };
    }
    return { shift: null, source: 'company', assignmentId: null, off: weekendDays.includes(weekday(k)) };
  };
  return { weekendDays, dayPlan, isOffDay: (employeeId, day) => dayPlan(employeeId, day).off };
}
