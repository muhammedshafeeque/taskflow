/**
 * Earned comp-off as "lots" (AUT-55): each approved claim holds `remaining` days of the comp-off leave type until
 * `expiresOn`. Comp-off leave takes from the lots that expire first and gives exactly those days back if cancelled.
 * Expired days simply stop counting; nothing has to run for them to drop out of the balance.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { HrmsCompOff } from './models/hrmsCompOff.model';
import { HrmsLeaveType } from './models/hrmsPolicy.model';
import { attendanceDay, localToday } from './attendanceDay';

type Oid = mongoose.Types.ObjectId;
const round2 = (n: number) => Math.round(n * 100) / 100;
const DAY = 86_400_000;

export async function isCompOffType(leaveTypeId: unknown): Promise<boolean> {
  if (!leaveTypeId) return false;
  return Boolean((await HrmsLeaveType.findById(leaveTypeId).select('compOff').lean())?.compOff);
}

/** The day earned days must still be valid on: the later of today and `asOf` (e.g. the first day of the leave). */
function cutoff(asOf?: Date | string | null): Date {
  const today = localToday();
  if (!asOf) return today;
  const day = attendanceDay(asOf);
  return day > today ? day : today;
}

const validOn = (lot: { expiresOn?: Date | null }, day: Date) => !lot.expiresOn || new Date(lot.expiresOn) > day;

/** Days of a comp-off leave type someone can use on `asOf`, what has expired unused, and the next expiry. */
export async function compOffBalance(employeeId: unknown, leaveTypeId: unknown, asOf?: Date | string | null) {
  const lots = await HrmsCompOff.find({ employeeId, leaveTypeId, status: 'approved' }).select('days remaining expiresOn').lean();
  const day = cutoff(asOf);
  const today = localToday();
  let available = 0;
  let expired = 0;
  let earned = 0;
  const expiring: Array<{ date: number; days: number }> = [];
  for (const lot of lots) {
    earned += lot.days;
    if (validOn(lot, day)) {
      available += lot.remaining;
      if (lot.expiresOn && lot.remaining > 0) expiring.push({ date: +new Date(lot.expiresOn), days: lot.remaining });
    } else if (!validOn(lot, today)) {
      expired += lot.remaining;
    }
  }
  const first = expiring.length ? Math.min(...expiring.map((e) => e.date)) : null;
  const next = first === null ? null : { date: new Date(first), days: round2(expiring.filter((e) => e.date === first).reduce((a, e) => a + e.days, 0)) };
  return { available: round2(available), expired: round2(expired), earned: round2(earned), nextExpiry: next };
}

/** When an approved claim's days expire (null = never), from the day worked. */
export function expiryFor(workDate: Date, expiryDays: number | null | undefined): Date | null {
  return expiryDays && expiryDays > 0 ? new Date(new Date(workDate).getTime() + expiryDays * DAY) : null;
}

/**
 * Take a comp-off leave's days from the person's lots, earliest expiry first. Each lot is decremented with a
 * conditional update, so two approvals at once can't spend the same day. All or nothing.
 */
export async function takeCompOff(leave: { employeeId: Oid; leaveTypeId?: Oid | null; startDate: Date; days: number }) {
  const day = cutoff(leave.startDate);
  const lots = (await HrmsCompOff.find({ employeeId: leave.employeeId, leaveTypeId: leave.leaveTypeId, status: 'approved', remaining: { $gt: 0 } }).select('remaining expiresOn workDate').lean())
    .filter((l) => validOn(l, day))
    .sort((a, b) => (a.expiresOn ? +new Date(a.expiresOn) : Infinity) - (b.expiresOn ? +new Date(b.expiresOn) : Infinity) || +new Date(a.workDate) - +new Date(b.workDate));
  const taken: Array<{ claimId: Oid; days: number }> = [];
  let need = leave.days;
  for (const lot of lots) {
    if (need <= 0) break;
    const take = round2(Math.min(lot.remaining, need));
    const res = await HrmsCompOff.updateOne({ _id: lot._id, status: 'approved', remaining: { $gte: take } }, { $inc: { remaining: -take } });
    if (!res.modifiedCount) continue;
    taken.push({ claimId: lot._id, days: take });
    need = round2(need - take);
  }
  if (need > 0) {
    await giveBackCompOff(taken);
    throw new ApiError(409, `Not enough comp-off left for this leave: ${round2(leave.days - need)} of ${leave.days} day(s) available on ${day.toISOString().slice(0, 10)}`);
  }
  return taken;
}

/** Put days back on the lots they came from (cancelled leave). Lots that have expired since stay expired. */
export async function giveBackCompOff(lots: Array<{ claimId: unknown; days: number }> | null | undefined) {
  for (const l of lots ?? []) await HrmsCompOff.updateOne({ _id: l.claimId }, { $inc: { remaining: l.days } });
}
