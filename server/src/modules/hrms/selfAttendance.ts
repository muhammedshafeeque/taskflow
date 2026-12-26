/**
 * AUT-180: what a person may mark for themselves in Me. Their own mark never replaces what HR, approved leave or
 * the system recorded for that day, and hours stay within their shift (more goes through an overtime claim).
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { HrmsAttendance } from './models/hrmsAttendance.model';
import { HrmsLeaveRequest } from './models/hrmsLeaveRequest.model';
import { defaultHoursFor } from './shifts.service';
import { closedPeriods, periodLabel, periodsBetween } from './closedPeriod';

const HALF = 12 * 3_600_000;
const SELF_STATUSES = ['present', 'remote', 'half_day'] as const;

/** Approved leave covering the day, if any. */
async function leaveOn(employeeId: unknown, day: Date) {
  return HrmsLeaveRequest.findOne({
    employeeId,
    status: 'approved',
    startDate: { $lt: new Date(day.getTime() + HALF) },
    endDate: { $gte: new Date(day.getTime() - HALF) },
  })
    .select('halfDay')
    .lean();
}

export async function markOwnAttendance(
  employee: { _id: unknown; taskflowOrganizationId: unknown },
  day: Date,
  input: { status?: unknown; hoursWorked?: unknown; note?: unknown },
  userId: string
) {
  const status = String(input.status ?? 'present');
  if (!(SELF_STATUSES as readonly string[]).includes(status)) throw new ApiError(400, 'You can mark present, remote or half day');
  const orgOid = employee.taskflowOrganizationId as mongoose.Types.ObjectId;
  const closed = await closedPeriods(orgOid, periodsBetween(day, day));
  if (closed.length) throw new ApiError(409, `Payroll for ${periodLabel(closed[0])} is closed. Ask HR to correct this day.`, { code: 'PAYROLL_PERIOD_CLOSED', periods: closed });
  const filter = { taskflowOrganizationId: orgOid, employeeId: employee._id, date: day };
  const existing = await HrmsAttendance.findOne(filter).select('status source workedMinutes').lean();

  // A day HR (or the system) set, or an older row with no source that says absent or holiday, stays as it is.
  const setByOthers = existing && (existing.source ? !['self', 'punch'].includes(existing.source) : ['absent', 'holiday'].includes(existing.status));
  if (setByOthers) {
    throw new ApiError(409, `HR has marked this day as ${existing.status.replace('_', ' ')}. To change it, ask for a correction from Me → Attendance.`, {
      code: 'ATTENDANCE_SET_BY_HR',
      status: existing.status,
    });
  }
  const leave = await leaveOn(employee._id, day);
  if (leave && !(leave.halfDay && status === 'half_day')) {
    throw new ApiError(409, leave.halfDay ? 'You are on approved half-day leave. Mark half day, or ask HR to change the leave.' : 'You are on approved leave this day. Cancel the leave first if you are working.', {
      code: 'ATTENDANCE_ON_LEAVE',
    });
  }

  const shiftHours = (await defaultHoursFor(orgOid, [employee._id], day)).get(String(employee._id)) ?? 8;
  const fullDay = status === 'half_day' ? Math.round(shiftHours * 50) / 100 : shiftHours;
  let hours = fullDay;
  if (input.hoursWorked !== undefined && input.hoursWorked !== '' && input.hoursWorked !== null) {
    hours = Number(input.hoursWorked);
    if (!Number.isFinite(hours) || hours < 0) throw new ApiError(400, 'Hours must be a number of 0 or more');
    if (hours > fullDay) {
      throw new ApiError(400, `You can record up to ${fullDay} hours for this day. Claim overtime for time beyond your shift.`, { code: 'HOURS_OVER_SHIFT', max: fullDay });
    }
  }
  return HrmsAttendance.findOneAndUpdate(
    filter,
    {
      $set: {
        status,
        // Hours from clock punches (AUT-58) stay.
        ...(existing?.workedMinutes && existing.workedMinutes > 0 ? {} : { hoursWorked: hours }),
        note: input.note ? String(input.note).slice(0, 300) : undefined,
        source: existing?.source === 'punch' ? 'punch' : 'self',
        markedBy: new mongoose.Types.ObjectId(userId),
      },
      $setOnInsert: { taskflowOrganizationId: orgOid },
    },
    { upsert: true, new: true }
  ).lean();
}
