import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { User } from '../auth/user.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { ApprovalPolicy, ApprovalRequest } from '../approvals/approval.models';
import { listPolicies, savePolicy } from '../approvals/approvals.service';
import { createLeave, decideLeave, employeeHistory } from './hrms.service';
import { adjustBalance, carryForward, getBalances, upsertLeaveType } from './policy.service';
import { claimCompOff, decideCompOff, listCompOff } from './compOff.service';
import { localToday } from './attendanceDay';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsAttendance } from './models/hrmsAttendance.model';
import { HrmsCompOff } from './models/hrmsCompOff.model';
import { HrmsLeaveRequest } from './models/hrmsLeaveRequest.model';
import { HrmsHoliday, HrmsLeaveType, HrmsSettings } from './models/hrmsPolicy.model';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../notifications/domainNotify', () => ({ notifyUsers: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const DAY = 86_400_000;
let mongo: MongoMemoryServer;
let org: mongoose.Types.ObjectId;
let ws = '';
let compOffType = '';
let ana = '';
const u: Record<string, string> = {};

const ymd = (d: Date) => d.toISOString().slice(0, 10);
const daysAgo = (n: number) => new Date(localToday().getTime() - n * DAY);
/** The `nth` most recent past day with this weekday (0 = Sunday … 6 = Saturday), never today. */
function past(weekday: number, nth = 1): Date {
  let d = daysAgo(1);
  for (let found = 0; ; d = new Date(d.getTime() - DAY)) if (d.getUTCDay() === weekday && ++found === nth) return d;
}
const worked = (date: Date, status = 'present') => HrmsAttendance.create({ taskflowOrganizationId: org, employeeId: ana, date, status });
const claim = (date: Date, extra: Record<string, unknown> = {}, by = u.ana) => claimCompOff(ws, { employeeId: ana, workDate: ymd(date), ...extra }, by);
const idOf = (doc: unknown) => String((doc as { _id: unknown })._id);
const balance = async (asOf?: Date) => (await getBalances(ws, ana, asOf)).find((b) => b.leaveTypeId === compOffType)!;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
afterAll(async () => {
  await flushAuditLogs();
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  await HrmsCompOff.createIndexes();
  (notifyUser as jest.Mock).mockClear();
  org = new mongoose.Types.ObjectId();
  ws = String(org);
  for (const name of ['ana', 'mo', 'hr', 'boss']) {
    u[name] = String((await User.create({ name, email: `${name}@x.test` }))._id);
    await OrganizationMember.create({ organization: org, user: u[name], status: 'active' });
  }
  await HrmsSettings.create({ taskflowOrganizationId: org, weekendDays: [0, 6], leaveYearStartMonth: 1 });
  compOffType = String((await upsertLeaveType(ws, { name: 'Comp-off', code: 'comp_off', compOff: true, compOffExpiryDays: 60, annualAllowance: 12 }))._id);
  const mo = await HrmsEmployee.create({ taskflowOrganizationId: org, employeeCode: 'MO', name: 'Mo', userId: u.mo, location: 'Kochi', joinedDate: new Date('2019-01-01') });
  ana = String((await HrmsEmployee.create({ taskflowOrganizationId: org, employeeCode: 'ANA', name: 'Ana', userId: u.ana, managerId: mo._id, location: 'Kochi', joinedDate: new Date('2020-01-01') }))._id);
});

describe('claiming comp-off (AUT-55)', () => {
  it('earns a day for a weekend worked, once the manager approves it', async () => {
    const sat = past(6);
    await worked(sat);
    const c = await claim(sat, { reason: 'Release' });
    expect(c).toMatchObject({ status: 'pending', days: 1, dayLabel: 'Saturday' });
    // The manager is asked, and nothing is earned yet.
    expect((notifyUser as jest.Mock).mock.calls.map(([n]) => n.userId)).toEqual([u.mo]);
    expect((await balance()).available).toBe(0);

    const done = await decideCompOff(ws, idOf(c), 'approved', { userId: u.mo });
    expect(done).toMatchObject({ status: 'approved', remaining: 1 });
    expect(ymd(new Date(done!.expiresOn!))).toBe(ymd(new Date(sat.getTime() + 60 * DAY)));
    expect(await balance()).toMatchObject({ compOff: true, available: 1, earned: 1, expired: 0, allocated: 1, used: 0 });
  });

  it('is tied to the attendance of that day: full, half, or none', async () => {
    const [sat, sun, sat2] = [past(6), past(0), past(6, 2)];
    await worked(sat, 'half_day');
    expect(await claim(sat)).toMatchObject({ days: 0.5 });
    await expect(claim(sun)).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/No work is recorded/) });
    await worked(sun, 'absent');
    await expect(claim(sun)).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/No work is recorded/) });
    await worked(sat2);
    expect(await claim(sat2, { halfDay: true })).toMatchObject({ days: 0.5 });
  });

  it('only for weekends and holidays where the person works, already worked, and not expired', async () => {
    const wed = past(3);
    await worked(wed);
    await expect(claim(wed)).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/working day/) });
    // A holiday in their location counts; one elsewhere, or an optional one, does not.
    await HrmsHoliday.create({ taskflowOrganizationId: org, date: past(2), name: 'Elsewhere day', location: 'Pune' });
    await HrmsHoliday.create({ taskflowOrganizationId: org, date: past(4), name: 'Optional day', optional: true });
    await HrmsHoliday.create({ taskflowOrganizationId: org, date: wed, name: 'Onam', location: 'Kochi' });
    expect(await claim(wed)).toMatchObject({ dayLabel: 'Onam' });
    await worked(past(2));
    await expect(claim(past(2))).rejects.toMatchObject({ statusCode: 400 });
    await worked(past(4));
    await expect(claim(past(4))).rejects.toMatchObject({ statusCode: 400 });

    await expect(claim(new Date(localToday().getTime() + 7 * DAY))).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/already worked/) });
    const old = past(6, 10); // 9+ weeks ago: past the 60-day expiry
    await worked(old);
    await expect(claim(old)).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/already have expired/) });

    await HrmsLeaveType.updateOne({ _id: compOffType }, { compOff: false });
    await expect(claim(wed)).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/not set up/) });
  });

  it('the database refuses a second live claim for the same day (two claims at once)', async () => {
    const sat = past(6);
    await worked(sat);
    const results = await Promise.allSettled([claim(sat), claim(sat), claim(sat)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await HrmsCompOff.countDocuments({ live: true })).toBe(1);
  });

  it('a day is claimed once; a rejected or cancelled claim frees the day', async () => {
    const sat = past(6);
    await worked(sat);
    const first = await claim(sat);
    await expect(claim(sat)).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/already been claimed/) });
    await decideCompOff(ws, idOf(first), 'rejected', { userId: u.mo });
    const second = await claim(sat);
    await decideCompOff(ws, idOf(second), 'cancelled', { userId: u.ana });
    const third = await claim(sat);
    await decideCompOff(ws, idOf(third), 'approved', { userId: u.mo });
    await expect(claim(sat)).rejects.toMatchObject({ statusCode: 409 });
    // A decided claim isn't decided again.
    await expect(decideCompOff(ws, idOf(first), 'approved', { userId: u.mo })).rejects.toMatchObject({ statusCode: 409 });
  });

  it('is never approved by the person it is for, nor by whoever filed it', async () => {
    const sat = past(6);
    await worked(sat);
    const own = await claim(sat);
    await expect(decideCompOff(ws, idOf(own), 'approved', { userId: u.ana })).rejects.toMatchObject({ statusCode: 403 });
    await expect(decideCompOff(ws, idOf(own), 'rejected', { userId: u.ana })).rejects.toMatchObject({ statusCode: 403 });
    await decideCompOff(ws, idOf(own), 'cancelled', { userId: u.ana });

    const filedByHr = await claim(sat, {}, u.hr);
    await expect(decideCompOff(ws, idOf(filedByHr), 'approved', { userId: u.hr })).rejects.toMatchObject({ statusCode: 403 });
    await expect(decideCompOff(ws, idOf(filedByHr), 'approved', { userId: u.mo })).resolves.toMatchObject({ status: 'approved' });
  });

  it('goes through the leave approval chain when it is on, and has no chain of its own', async () => {
    await savePolicy(ws, 'leave', { enabled: true, steps: [{ name: 'HR boss', kind: 'users', userIds: [u.boss] }] }, { userId: u.hr });
    expect((await listPolicies(ws)).map((p) => p.recordType)).not.toContain('comp_off');
    await expect(savePolicy(ws, 'comp_off', { enabled: true }, { userId: u.hr })).rejects.toMatchObject({ statusCode: 400 });

    const sat = past(6);
    await worked(sat);
    const c = await claim(sat);
    const req = await ApprovalRequest.findOne({ recordType: 'comp_off', recordId: idOf(c) }).lean();
    expect(req?.currentApproverIds.map(String)).toEqual([u.boss]);
    // The manager is not on the chain, so cannot decide it.
    await expect(decideCompOff(ws, idOf(c), 'approved', { userId: u.mo })).rejects.toMatchObject({ statusCode: 403 });
    await decideCompOff(ws, idOf(c), 'approved', { userId: u.boss });
    expect((await HrmsCompOff.findById(idOf(c)).lean())?.status).toBe('approved');
    expect((await balance()).available).toBe(1);
    expect(await ApprovalPolicy.countDocuments({ recordType: 'comp_off' })).toBe(0);
  });
});

describe('taking comp-off (AUT-55)', () => {
  async function earned(date: Date) {
    await worked(date);
    const c = await claim(date);
    await decideCompOff(ws, idOf(c), 'approved', { userId: u.mo });
    return idOf(c);
  }
  const takeLeave = (from: Date, to: Date) => createLeave(ws, { employeeId: ana, leaveTypeId: compOffType, startDate: ymd(from), endDate: ymd(to) }, null, u.ana);
  const nextWeekday = (weekday: number, weeks = 0) => {
    let d = new Date(localToday().getTime() + DAY);
    while (d.getUTCDay() !== weekday) d = new Date(d.getTime() + DAY);
    return new Date(d.getTime() + weeks * 7 * DAY);
  };

  it('can be taken like any leave, uses the days that expire first, and comes back when cancelled', async () => {
    const older = await earned(past(6, 2));
    const newer = await earned(past(6));
    const mon = nextWeekday(1);
    // Three days asked, two earned.
    await expect(takeLeave(mon, new Date(mon.getTime() + 2 * DAY))).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/Not enough Comp-off/) });
    const leave = await takeLeave(mon, mon);
    // Pending leave holds its day: only one more can be asked for.
    await expect(takeLeave(new Date(mon.getTime() + DAY), new Date(mon.getTime() + 2 * DAY))).rejects.toMatchObject({ statusCode: 400 });
    await decideLeave(idOf(leave), ws, 'approved', u.mo);
    const stored = await HrmsLeaveRequest.findById(idOf(leave)).lean();
    expect(stored?.compOffLots?.map((l) => [String(l.claimId), l.days])).toEqual([[older, 1]]);
    expect((await balance()).available).toBe(1);
    expect((await HrmsCompOff.findById(older).lean())?.remaining).toBe(0);

    // A claim whose day has been taken can't be cancelled; one still unused can.
    await expect(decideCompOff(ws, older, 'cancelled', { userId: u.hr })).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/already been taken/) });

    await decideLeave(idOf(leave), ws, 'cancelled', u.ana);
    expect((await HrmsCompOff.findById(older).lean())?.remaining).toBe(1);
    expect((await balance()).available).toBe(2);
    await decideCompOff(ws, newer, 'cancelled', { userId: u.hr });
    expect((await balance()).available).toBe(1);
  });

  it('expired days drop out of the balance and cannot be taken', async () => {
    const id = await earned(past(6));
    const expiresOn = (await HrmsCompOff.findById(id).lean())!.expiresOn!;
    // Leave after the expiry can't use it; leave before it can.
    expect((await balance(new Date(expiresOn))).available).toBe(0);
    await expect(takeLeave(new Date(expiresOn), new Date(expiresOn))).rejects.toMatchObject({ statusCode: 400 });
    const mon = nextWeekday(1);
    const leave = await takeLeave(mon, mon);

    // It expires before the leave is approved: the approval is refused and the leave stays pending.
    await HrmsCompOff.updateOne({ _id: id }, { expiresOn: daysAgo(0) });
    await expect(decideLeave(idOf(leave), ws, 'approved', u.mo)).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/Not enough comp-off/) });
    expect((await HrmsLeaveRequest.findById(idOf(leave)).lean())?.status).toBe('pending');
    expect(await balance()).toMatchObject({ available: 0, expired: 1 });
    expect((await listCompOff(ws, { employeeId: ana }))[0]).toMatchObject({ expired: true, expiredDays: 1 });
  });

  it('with the leave chain on, leave whose comp-off ran out is closed as rejected rather than left hanging', async () => {
    await savePolicy(ws, 'leave', { enabled: true, steps: [{ name: 'HR boss', kind: 'users', userIds: [u.boss] }] }, { userId: u.hr });
    await worked(past(6));
    const c = await claim(past(6));
    await decideCompOff(ws, idOf(c), 'approved', { userId: u.boss });
    const mon = nextWeekday(1);
    const leave = await takeLeave(mon, mon);
    await HrmsCompOff.updateOne({ _id: idOf(c) }, { expiresOn: daysAgo(0) });
    await decideLeave(idOf(leave), ws, 'approved', u.boss, false, null, []);
    expect((await HrmsLeaveRequest.findById(idOf(leave)).lean())?.status).toBe('rejected');
    expect((notifyUser as jest.Mock).mock.calls.some(([n]) => n.userId === u.ana && /could not be approved/.test(n.title))).toBe(true);
  });

  it('is only earned through claims: no hand adjustments, no allowance, no carry forward', async () => {
    await expect(adjustBalance(ws, ana, compOffType, 2)).rejects.toMatchObject({ statusCode: 400 });
    expect(await balance()).toMatchObject({ allocated: 0, available: 0 });
    expect(await HrmsLeaveType.findById(compOffType).lean()).toMatchObject({ paid: true, annualAllowance: 0, carryForwardMax: 0, allowNegative: false });
    await upsertLeaveType(ws, { carryForwardMax: 5, annualAllowance: 10 }, compOffType);
    expect(await HrmsLeaveType.findById(compOffType).lean()).toMatchObject({ annualAllowance: 0, carryForwardMax: 0 });
    await carryForward(ws, new Date().getFullYear() - 1);
    // Only one comp-off type: turning it on for another turns it off here.
    const other = await upsertLeaveType(ws, { name: 'Lieu days', compOff: true });
    expect((await HrmsLeaveType.findById(compOffType).lean())?.compOff).toBe(false);
    expect((await HrmsLeaveType.findById(other._id).lean())?.compOff).toBe(true);
  });

  it('counts as history, so an employee with claims is archived rather than deleted', async () => {
    await worked(past(6));
    await HrmsAttendance.deleteMany({});
    await HrmsCompOff.create({ taskflowOrganizationId: org, employeeId: ana, workDate: past(6), attendanceId: new mongoose.Types.ObjectId(), days: 1, requestedBy: u.ana });
    expect(await employeeHistory(org, new mongoose.Types.ObjectId(ana))).toEqual(['comp-off claims']);
  });
});
