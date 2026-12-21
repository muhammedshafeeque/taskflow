/** Days of pay lost in a month: absences and approved unpaid leave, each date counted once. */
import mongoose from 'mongoose';
import { HrmsAttendance } from './models/hrmsAttendance.model';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsLeaveRequest } from './models/hrmsLeaveRequest.model';
import { HrmsHoliday, HrmsLeaveType, HrmsSettings } from './models/hrmsPolicy.model';
import { loadShiftCalendar } from './shiftCalendar';

const DAY = 86_400_000;
const HALF = 12 * 60 * 60 * 1000;

/**
 * The calendar day a stored date stands for. HR marks attendance at the server's local midnight and self-service
 * at UTC midnight; east of UTC the first lands on the previous UTC date. Noon of the stored instant is on the
 * intended day for any offset between UTC−12 and UTC+12.
 */
export function calendarDay(d: Date | string): string {
  return new Date(new Date(d).getTime() + HALF).toISOString().slice(0, 10);
}

export interface Absence {
  employeeId: string;
  date: Date | string;
  status: 'absent' | 'half_day';
}
export interface UnpaidLeave {
  employeeId: string;
  startDate: Date | string;
  endDate: Date | string;
  halfDay?: boolean;
}
export interface WorkCalendar {
  /** First day of the month and the first day after it, YYYY-MM-DD. */
  from: string;
  to: string;
  weekendDays: number[];
  /** Someone's days off by their shift (AUT-56); without it, the company weekend days. */
  isOffDay?: (employeeId: string, day: string) => boolean;
  /** Mandatory holidays that apply to this employee, YYYY-MM-DD. */
  holidaysFor: (employeeId: string) => Set<string>;
}

/** Why a date is unpaid: an absence in attendance, or approved unpaid leave. */
export type LossOfPayWhy = 'absent' | 'half_day' | 'unpaid_leave';

/**
 * Per employee, the share of each date that is unpaid (1 or ½) — the larger of attendance and leave on that date,
 * never their sum. Leave skips days off (their shift, else weekends) and holidays, as its day count does.
 */
export function lossOfPayByDay(absences: Absence[], leaves: UnpaidLeave[], cal: WorkCalendar): Map<string, Map<string, { share: number; why: LossOfPayWhy }>> {
  const byEmployee = new Map<string, Map<string, { share: number; why: LossOfPayWhy }>>();
  const mark = (employeeId: string, day: string, share: number, why: LossOfPayWhy) => {
    if (day < cal.from || day >= cal.to) return;
    const days = byEmployee.get(employeeId) ?? new Map<string, { share: number; why: LossOfPayWhy }>();
    if (share > (days.get(day)?.share ?? 0)) days.set(day, { share, why });
    byEmployee.set(employeeId, days);
  };
  for (const a of absences) mark(String(a.employeeId), calendarDay(a.date), a.status === 'half_day' ? 0.5 : 1, a.status);
  const isOff = cal.isOffDay ?? ((_id: string, day: string) => cal.weekendDays.includes(new Date(`${day}T00:00:00Z`).getUTCDay()));
  for (const l of leaves) {
    const id = String(l.employeeId);
    const holidays = cal.holidaysFor(id);
    const first = calendarDay(l.startDate);
    const last = calendarDay(l.endDate);
    // A half day only means anything on a one-day request.
    const share = l.halfDay && first === last ? 0.5 : 1;
    for (let t = Date.parse(first); t <= Date.parse(last); t += DAY) {
      const day = new Date(t).toISOString().slice(0, 10);
      if (isOff(id, day) || holidays.has(day)) continue;
      mark(id, day, share, 'unpaid_leave');
    }
  }
  return byEmployee;
}

/** Per employee, the unpaid days of the month added up. */
export function lossOfPayDays(absences: Absence[], leaves: UnpaidLeave[], cal: WorkCalendar): Map<string, number> {
  return new Map([...lossOfPayByDay(absences, leaves, cal)].map(([id, days]) => [id, [...days.values()].reduce((s, d) => s + d.share, 0)]));
}

/** Working days between two calendar days (inclusive), for one employee's location. Days off: weekdays, or a test per day (their shift, AUT-56). */
export function workingDaysBetween(first: string, last: string, daysOff: number[] | ((day: string) => boolean), holidays: Set<string>): number {
  const isOff = typeof daysOff === 'function' ? daysOff : (day: string) => daysOff.includes(new Date(`${day}T00:00:00Z`).getUTCDay());
  let n = 0;
  for (let t = Date.parse(first); t <= Date.parse(last); t += DAY) {
    const day = new Date(t).toISOString().slice(0, 10);
    if (!isOff(day) && !holidays.has(day)) n++;
  }
  return n;
}

/** Weekends and mandatory holidays for a month, by location. */
export async function loadWorkCalendar(orgOid: mongoose.Types.ObjectId, start: Date, end: Date) {
  const [settings, holidays] = await Promise.all([
    HrmsSettings.findOne({ taskflowOrganizationId: orgOid }).select('weekendDays').lean(),
    HrmsHoliday.find({ taskflowOrganizationId: orgOid, optional: false, date: { $gte: new Date(start.getTime() - HALF), $lt: new Date(end.getTime() + HALF) } })
      .select('date location')
      .lean(),
  ]);
  return {
    weekendDays: settings?.weekendDays ?? [0, 6],
    holidaysAt: (location?: string | null) => new Set(holidays.filter((h) => !h.location || h.location === (location ?? '')).map((h) => calendarDay(h.date))),
  };
}

/** Loss-of-pay days per employee for a payroll month (`start` inclusive, `end` exclusive, UTC midnights). */
export async function lossOfPayForMonth(orgOid: mongoose.Types.ObjectId, start: Date, end: Date): Promise<Map<string, number>> {
  return new Map([...(await lossOfPayDatesForMonth(orgOid, start, end))].map(([id, days]) => [id, [...days.values()].reduce((s, d) => s + d.share, 0)]));
}

/** The same, date by date and with the reason, optionally for one employee only (their own payslip, AUT-116). */
export async function lossOfPayDatesForMonth(orgOid: mongoose.Types.ObjectId, start: Date, end: Date, employeeId?: unknown) {
  const one = employeeId ? { employeeId } : {};
  const unpaidTypes = await HrmsLeaveType.find({ taskflowOrganizationId: orgOid, paid: false }).distinct('_id');
  const [attendance, leaves, settings, holidays] = await Promise.all([
    // Half a day either side, so local-midnight records at the month's edges are found; calendarDay sorts them out.
    HrmsAttendance.find({
      taskflowOrganizationId: orgOid,
      date: { $gte: new Date(start.getTime() - HALF), $lt: new Date(end.getTime() + HALF) },
      status: { $in: ['absent', 'half_day'] },
      ...one,
    })
      .select('employeeId date status')
      .lean(),
    HrmsLeaveRequest.find({
      taskflowOrganizationId: orgOid,
      status: 'approved',
      ...one,
      startDate: { $lt: new Date(end.getTime() + HALF) },
      endDate: { $gte: new Date(start.getTime() - HALF) },
      $or: [{ leaveTypeId: { $in: unpaidTypes } }, { leaveTypeId: null, type: 'unpaid' }],
    })
      .select('employeeId startDate endDate halfDay')
      .lean(),
    HrmsSettings.findOne({ taskflowOrganizationId: orgOid }).select('weekendDays').lean(),
    HrmsHoliday.find({ taskflowOrganizationId: orgOid, optional: false, date: { $gte: new Date(start.getTime() - HALF), $lt: new Date(end.getTime() + HALF) } })
      .select('date location')
      .lean(),
  ]);
  const ids = [...new Set(leaves.map((l) => String(l.employeeId)))];
  const locationOf = new Map(
    (await HrmsEmployee.find({ _id: { $in: ids } }).select('location').lean()).map((e) => [String(e._id), e.location ?? ''])
  );
  // Unpaid leave skips each person's days off by their shift, as its day count did (AUT-56).
  const shifts = await loadShiftCalendar(orgOid, ids, start, new Date(end.getTime() - DAY));
  const holidaysFor = (employeeId: string) =>
    new Set(holidays.filter((h) => !h.location || h.location === locationOf.get(employeeId)).map((h) => calendarDay(h.date)));
  return lossOfPayByDay(
    attendance.map((a) => ({ employeeId: String(a.employeeId), date: a.date, status: a.status as Absence['status'] })),
    leaves.map((l) => ({ employeeId: String(l.employeeId), startDate: l.startDate, endDate: l.endDate, halfDay: Boolean(l.halfDay) })),
    {
      from: start.toISOString().slice(0, 10),
      to: end.toISOString().slice(0, 10),
      weekendDays: settings?.weekendDays ?? [0, 6],
      isOffDay: (employeeId, day) => shifts.isOffDay(employeeId, day),
      holidaysFor,
    }
  );
}
