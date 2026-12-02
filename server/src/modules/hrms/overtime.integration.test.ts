import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { User } from '../auth/user.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { ApprovalRequest } from '../approvals/approval.models';
import { savePolicy } from '../approvals/approvals.service';
import { employeeHistory } from './hrms.service';
import { getBalances, upsertLeaveType } from './policy.service';
import { claimOvertime, compOffDaysFor, decideOvertime, hourlyPay, listOvertime, overtimePay } from './overtime.service';
import { generatePayrollRun, getPayrollSettings, setPayrollRunStatus, updatePayrollSettings } from './payroll.service';
import { localToday } from './attendanceDay';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsAttendance } from './models/hrmsAttendance.model';
import { HrmsCompOff } from './models/hrmsCompOff.model';
import { HrmsOvertime } from './models/hrmsOvertime.model';
import { HrmsPayrollSettings } from './models/hrmsPayroll.model';
import { HrmsHoliday, HrmsSettings } from './models/hrmsPolicy.model';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../notifications/domainNotify', () => ({ notifyUsers: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const DAY = 86_400_000;
const APPROVE = { permissions: [TASK_FLOW_PERMISSIONS.TASKFLOW.HR.PAYROLL.APPROVE] };
let mongo: MongoMemoryServer;
let org: mongoose.Types.ObjectId;
let ws = '';
let ana = '';
const u: Record<string, string> = {};

const ymd = (d: Date) => d.toISOString().slice(0, 10);
/** The most recent past day (not today) with this weekday, 0 = Sunday … 6 = Saturday. */
function past(weekday: number, nth = 1): Date {
  let d = new Date(localToday().getTime() - DAY);
  for (let found = 0; ; d = new Date(d.getTime() - DAY)) if (d.getUTCDay() === weekday && ++found === nth) return d;
}
const worked = (date: Date, status = 'present') => HrmsAttendance.create({ taskflowOrganizationId: org, employeeId: ana, date, status });
const record = (date: Date, extra: Record<string, unknown> = {}, by = u.ana) => claimOvertime(ws, { employeeId: ana, workDate: ymd(date), minutes: 120, reason: 'Release night', ...extra }, by);
const idOf = (doc: unknown) => String((doc as { _id: unknown })._id);
const period = (d: Date) => ymd(d).slice(0, 7);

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
  await Promise.all([HrmsOvertime.createIndexes(), HrmsCompOff.createIndexes()]);
  (notifyUser as jest.Mock).mockClear();
  org = new mongoose.Types.ObjectId();
  ws = String(org);
  for (const name of ['ana', 'mo', 'hr', 'boss']) {
    u[name] = String((await User.create({ name, email: `${name}@x.test` }))._id);
    await OrganizationMember.create({ organization: org, user: u[name], status: 'active' });
  }
  await HrmsSettings.create({ taskflowOrganizationId: org, weekendDays: [0, 6], leaveYearStartMonth: 1 });
  // 264,000 a year = 22,000 a month; over 22 days of 8 hours that is 125 an hour.
  await HrmsPayrollSettings.create({ taskflowOrganizationId: org, workingDaysPerMonth: 22, components: [{ name: 'Basic', kind: 'earning', calc: 'percent_of_ctc', value: 100 }] });
  const mo = await HrmsEmployee.create({ taskflowOrganizationId: org, employeeCode: 'MO', name: 'Mo', userId: u.mo, joinedDate: new Date('2019-01-01'), annualCtc: 264_000 });
  ana = String(
    (await HrmsEmployee.create({ taskflowOrganizationId: org, employeeCode: 'ANA', name: 'Ana', userId: u.ana, managerId: mo._id, joinedDate: new Date('2020-01-01'), annualCtc: 264_000, currency: 'INR' }))._id
  );
});

describe('recording overtime (AUT-57)', () => {
  it('is tied to attendance, needs a reason, and asks the manager', async () => {
    const wed = past(3);
    await expect(record(wed)).rejects.toMatchObject({ statusCode: 400, message: /Mark attendance/ });
    await worked(wed);
    await expect(record(wed, { reason: '' })).rejects.toMatchObject({ statusCode: 400, message: /what the overtime was for/ });
    await expect(record(wed, { minutes: 10 })).rejects.toMatchObject({ statusCode: 400 });
    await expect(record(wed, { minutes: 600 })).rejects.toMatchObject({ statusCode: 400, message: /At most 8h/ });
    await expect(record(new Date(localToday().getTime() + DAY))).rejects.toMatchObject({ statusCode: 400 });

    const o = await record(wed, { hours: 2.5, minutes: undefined });
    expect(o).toMatchObject({ status: 'pending', minutes: 150, dayKind: 'working', compensation: 'pay' });
    expect((notifyUser as jest.Mock).mock.calls.map(([n]) => n.userId)).toEqual([u.mo]);
    await expect(record(wed)).rejects.toMatchObject({ statusCode: 409 });

    // Absent days are not work.
    const tue = past(2);
    await worked(tue, 'absent');
    await expect(record(tue)).rejects.toMatchObject({ statusCode: 400 });
  });

  it('is never approved by whoever worked or recorded it', async () => {
    const wed = past(3);
    await worked(wed);
    const mine = await record(wed);
    await expect(decideOvertime(ws, idOf(mine), 'approved', { userId: u.ana })).rejects.toMatchObject({ statusCode: 403 });
    await decideOvertime(ws, idOf(mine), 'cancelled', { userId: u.ana });

    const byHr = await record(wed, {}, u.hr);
    await expect(decideOvertime(ws, idOf(byHr), 'approved', { userId: u.hr })).rejects.toMatchObject({ statusCode: 403 });
    const ok = await decideOvertime(ws, idOf(byHr), 'approved', { userId: u.mo });
    expect(ok).toMatchObject({ status: 'approved', rate: 1.5 });
    expect((await HrmsAttendance.findOne({ employeeId: ana }).lean())?.overtimeMinutes).toBe(120);
    await expect(decideOvertime(ws, idOf(byHr), 'rejected', { userId: u.mo })).rejects.toMatchObject({ statusCode: 409 });
    expect(await employeeHistory(org, new mongoose.Types.ObjectId(ana))).toContain('overtime');
  });

  it('pays days off and holidays at the day-off rate', async () => {
    const sat = past(6);
    await worked(sat);
    const o = await record(sat);
    expect(o).toMatchObject({ dayKind: 'off', dayLabel: 'Saturday' });
    expect(await decideOvertime(ws, idOf(o), 'approved', { userId: u.mo })).toMatchObject({ rate: 2 });

    const thu = past(4);
    await HrmsHoliday.create({ taskflowOrganizationId: org, name: 'Founders Day', date: thu, optional: false });
    await worked(thu);
    expect(await record(thu)).toMatchObject({ dayKind: 'holiday', dayLabel: 'Founders Day' });
  });

  it('goes through the overtime approval chain when it is on', async () => {
    await savePolicy(ws, 'overtime', { enabled: true, steps: [{ name: 'Ops head', kind: 'users', userIds: [u.boss] }] }, { userId: u.hr });
    const wed = past(3);
    await worked(wed);
    const o = await record(wed);
    const req = await ApprovalRequest.findOne({ recordType: 'overtime', recordId: idOf(o) }).lean();
    expect(req?.currentApproverIds.map(String)).toEqual([u.boss]);
    await expect(decideOvertime(ws, idOf(o), 'approved', { userId: u.mo })).rejects.toMatchObject({ statusCode: 403 });
    await decideOvertime(ws, idOf(o), 'approved', { userId: u.boss });
    expect((await HrmsOvertime.findById(idOf(o)).lean())?.status).toBe('approved');
  });
});

describe('overtime in payroll (AUT-57)', () => {
  it('works out pay from salary or hourly cost', () => {
    const s = { basis: 'salary' as const, hoursPerDay: 8, workingDaysPerMonth: 22 };
    expect(hourlyPay({ annualCtc: 264_000 }, s)).toBe(125);
    expect(hourlyPay({ annualCtc: 264_000, hourlyCostRate: 300 }, { ...s, basis: 'hourly_cost' })).toBe(300);
    // No hourly cost on record: falls back to salary.
    expect(hourlyPay({ annualCtc: 264_000 }, { ...s, basis: 'hourly_cost' })).toBe(125);
    expect(overtimePay(150, 125, 1.5)).toBe(468.75);
    expect(compOffDaysFor(480, 480)).toBe(1);
    expect(compOffDaysFor(240, 480)).toBe(0.5);
    expect(compOffDaysFor(200, 480)).toBe(0);
  });

  it('flows into the next draft run, must match it to finalize, and is paid once', async () => {
    const wed = past(3);
    await worked(wed);
    const o = await record(wed, {}, u.ana);
    // Pending overtime is not paid.
    let run = await generatePayrollRun(ws, period(wed), u.hr);
    let slip = run!.payslips.find((p) => String(p.employeeId) === ana)!;
    expect(slip.overtime).toHaveLength(0);

    await decideOvertime(ws, idOf(o), 'approved', { userId: u.mo });
    run = await generatePayrollRun(ws, period(wed), u.hr);
    slip = run!.payslips.find((p) => String(p.employeeId) === ana)!;
    expect(slip.overtime).toMatchObject([{ minutes: 120, rate: 1.5, hourly: 125, amount: 375 }]);
    expect(slip.earnings).toContainEqual({ name: 'Overtime 2h at 1.5×', amount: 375 });
    expect((await HrmsOvertime.findById(idOf(o)).lean())?.payrollRunId?.toString()).toBe(idOf(run));

    await setPayrollRunStatus(ws, idOf(run), 'finalized', u.boss, APPROVE);
    // Held by a finalized run: it can't be cancelled any more.
    await expect(decideOvertime(ws, idOf(o), 'cancelled', { userId: u.hr })).rejects.toMatchObject({ statusCode: 409 });
    await setPayrollRunStatus(ws, idOf(run), 'paid', u.hr);
    expect(await HrmsOvertime.findById(idOf(o)).lean()).toMatchObject({ status: 'paid', amount: 375, currency: 'INR' });

    // The next month's run does not pay it again.
    const [y, m] = period(wed).split('-').map(Number);
    const next = `${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, '0')}`;
    const later = await generatePayrollRun(ws, next, u.hr);
    expect(later!.payslips.find((p) => String(p.employeeId) === ana)!.overtime).toHaveLength(0);
  });

  it('cancelling approved overtime in a draft takes it out on recalculation', async () => {
    const wed = past(3);
    await worked(wed);
    const o = await record(wed, {}, u.hr);
    await decideOvertime(ws, idOf(o), 'approved', { userId: u.mo });
    const draft = await generatePayrollRun(ws, period(wed), u.hr);
    await decideOvertime(ws, idOf(o), 'cancelled', { userId: u.hr });
    expect(await HrmsOvertime.findById(idOf(o)).lean()).toMatchObject({ status: 'cancelled', payrollRunId: null, live: false });
    // The draft still pays it, so it can't be finalized until it is recalculated.
    await expect(setPayrollRunStatus(ws, idOf(draft), 'finalized', u.boss, APPROVE)).rejects.toMatchObject({ statusCode: 409, message: /Overtime changed/ });
    const run = await generatePayrollRun(ws, period(wed), u.hr);
    expect(run!.payslips.find((p) => String(p.employeeId) === ana)!.overtime).toHaveLength(0);
    expect((await HrmsAttendance.findOne({ employeeId: ana }).lean())?.overtimeMinutes).toBe(0);
  });

  it('has settings HR can change, within limits', async () => {
    expect((await getPayrollSettings(ws)).overtime).toMatchObject({ rate: 1.5, offDayRate: 2, basis: 'salary', hoursPerDay: 8, maxMinutesPerDay: 480, allowCompOff: true });
    await updatePayrollSettings(ws, { overtime: { rate: 1.25, basis: 'hourly_cost', allowCompOff: false } });
    expect((await getPayrollSettings(ws)).overtime).toMatchObject({ rate: 1.25, offDayRate: 2, basis: 'hourly_cost', allowCompOff: false });
    await expect(updatePayrollSettings(ws, { overtime: { rate: 50 } })).rejects.toMatchObject({ statusCode: 400 });
    await expect(updatePayrollSettings(ws, { overtime: { basis: 'magic' } })).rejects.toMatchObject({ statusCode: 400 });
    const wed = past(3);
    await worked(wed);
    await expect(record(wed, { compensation: 'comp_off' })).rejects.toMatchObject({ statusCode: 400, message: /turned off/ });
  });
});

describe('comp-off instead of pay (AUT-57 with AUT-55)', () => {
  it('earns comp-off days on approval and gives them back when cancelled', async () => {
    const wed = past(3);
    await worked(wed);
    await expect(record(wed, { compensation: 'comp_off' })).rejects.toMatchObject({ statusCode: 400, message: /Comp-off is not set up/ });
    const type = String((await upsertLeaveType(ws, { name: 'Comp-off', code: 'comp_off', compOff: true, compOffExpiryDays: 60, annualAllowance: 0 }))._id);
    await expect(record(wed, { compensation: 'comp_off', minutes: 120 })).rejects.toMatchObject({ statusCode: 400, message: /half a working day/ });

    const o = await record(wed, { compensation: 'comp_off', minutes: 240 }, u.hr);
    expect(o).toMatchObject({ compensation: 'comp_off', compOffDays: 0.5 });
    const approved = await decideOvertime(ws, idOf(o), 'approved', { userId: u.mo });
    const lot = await HrmsCompOff.findById(approved!.compOffId).lean();
    expect(lot).toMatchObject({ status: 'approved', days: 0.5, remaining: 0.5, dayLabel: 'Overtime, 4h' });
    expect((await getBalances(ws, ana)).find((b) => b.leaveTypeId === type)?.available).toBe(0.5);
    // Comp-off overtime is not paid.
    const run = await generatePayrollRun(ws, period(wed), u.hr);
    expect(run!.payslips.find((p) => String(p.employeeId) === ana)!.overtime).toHaveLength(0);

    await decideOvertime(ws, idOf(o), 'cancelled', { userId: u.hr });
    expect((await HrmsCompOff.findById(approved!.compOffId).lean())?.status).toBe('cancelled');
    expect((await getBalances(ws, ana)).find((b) => b.leaveTypeId === type)?.available).toBe(0);
    expect(await listOvertime(ws, { status: 'cancelled' })).toHaveLength(1);
  });
});
