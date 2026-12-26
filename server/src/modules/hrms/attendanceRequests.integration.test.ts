import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { User } from '../auth/user.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { createRequest, decideRequest, myRequests } from './attendanceRequests.service';
import { updateHrSettings } from './policy.service';
import { localToday } from './attendanceDay';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsAttendance } from './models/hrmsAttendance.model';
import { HrmsPayrollAdjustment } from './models/hrmsPayrollAdjustment.model';
import { HrmsPayrollRun, HrmsPayrollSettings } from './models/hrmsPayroll.model';
import { HrmsSettings } from './models/hrmsPolicy.model';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../notifications/domainNotify', () => ({ notifyUsers: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const DAY = 86_400_000;
const H = TASK_FLOW_PERMISSIONS.TASKFLOW.HR;
let mongo: MongoMemoryServer;
let org: mongoose.Types.ObjectId;
let ws = '';
let jo: InstanceType<typeof HrmsEmployee>;
const u: Record<string, string> = {};
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const idOf = (doc: unknown) => String((doc as { _id: unknown })._id);
/** The most recent past day (not today) with this weekday. */
function past(weekday: number): Date {
  let d = new Date(localToday().getTime() - DAY);
  while (d.getUTCDay() !== weekday) d = new Date(d.getTime() - DAY);
  return d;
}
/** The next day from tomorrow on with this weekday. */
function ahead(weekday: number): Date {
  let d = new Date(localToday().getTime() + DAY);
  while (d.getUTCDay() !== weekday) d = new Date(d.getTime() + DAY);
  return d;
}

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
  org = new mongoose.Types.ObjectId();
  ws = String(org);
  for (const name of ['jo', 'dev', 'hana']) {
    const grant = name === 'hana' ? { permissionOverrides: { granted: [H.ATTENDANCE.MANAGE, H.PAYROLL.MANAGE] } } : {};
    u[name] = String((await User.create({ name, email: `${name}@x.test`, ...grant }))._id);
    await OrganizationMember.create({ organization: org, user: u[name], status: 'active' });
  }
  await HrmsSettings.create({ taskflowOrganizationId: org, weekendDays: [0, 6], leaveYearStartMonth: 1 });
  await HrmsPayrollSettings.create({ taskflowOrganizationId: org, workingDaysPerMonth: 22, components: [{ name: 'Basic', kind: 'earning', calc: 'percent_of_ctc', value: 100 }] });
  const dev = await HrmsEmployee.create({ taskflowOrganizationId: org, employeeCode: 'DEV', name: 'Dev', userId: u.dev, joinedDate: new Date('2019-01-01') });
  jo = await HrmsEmployee.create({ taskflowOrganizationId: org, employeeCode: 'JO', name: 'Jo', userId: u.jo, managerId: dev._id, joinedDate: new Date('2020-01-01'), annualCtc: 264_000, currency: 'INR' });
});

describe('attendance corrections and work from home (AUT-183)', () => {
  it('Jo asks to correct a missed punch last Tuesday; Dev approves from My team and the day keeps its history', async () => {
    const tue = past(2);
    await HrmsAttendance.create({ taskflowOrganizationId: org, employeeId: jo._id, date: tue, status: 'absent', hoursWorked: 0, source: 'hr' });
    await expect(createRequest(ws, jo, { kind: 'correction', date: ymd(localToday()), reason: 'Forgot' }, undefined, u.jo)).rejects.toMatchObject({ statusCode: 400 });
    await expect(createRequest(ws, jo, { kind: 'correction', date: ymd(new Date(localToday().getTime() - 40 * DAY)), reason: 'Old' }, undefined, u.jo)).rejects.toMatchObject({ message: /go back 30 days/ });
    const r = await createRequest(ws, jo, { kind: 'correction', date: ymd(tue), status: 'present', inTime: '09:00', outTime: '17:30', reason: 'Card reader was down' }, undefined, u.jo);
    expect(r).toMatchObject({ state: 'pending', stage: 'manager' });
    await expect(createRequest(ws, jo, { kind: 'correction', date: ymd(tue), reason: 'Again' }, undefined, u.jo)).rejects.toMatchObject({ statusCode: 409 });

    // Jo can't approve it; Hana isn't Jo's manager, so not from My team.
    await expect(decideRequest(ws, idOf(r), 'approved', { userId: u.jo }, { as: 'self' })).rejects.toMatchObject({ statusCode: 403 });
    await expect(decideRequest(ws, idOf(r), 'approved', { userId: u.hana }, { as: 'manager' })).rejects.toMatchObject({ statusCode: 404 });
    const done = await decideRequest(ws, idOf(r), 'approved', { userId: u.dev }, { as: 'manager' });
    expect(done).toMatchObject({ state: 'approved' });
    const day = await HrmsAttendance.findOne({ employeeId: jo._id, date: tue }).lean();
    expect(day).toMatchObject({ status: 'present', hoursWorked: 8.5, source: 'regularized' });
    expect(day!.history).toEqual([expect.objectContaining({ reason: 'Card reader was down', from: expect.objectContaining({ status: 'absent', source: 'hr' }) })]);
  });

  it('goes on to HR after the manager when the workspace asks for that', async () => {
    await updateHrSettings(ws, { attendanceRequestsNeedHr: true });
    const r = await createRequest(ws, jo, { kind: 'correction', date: ymd(past(3)), status: 'remote', reason: 'Was at home' }, undefined, u.jo);
    const mid = await decideRequest(ws, idOf(r), 'approved', { userId: u.dev }, { as: 'manager' });
    expect(mid).toMatchObject({ state: 'pending', stage: 'hr' });
    expect(await HrmsAttendance.exists({ employeeId: jo._id, date: past(3) })).toBeNull();
    await decideRequest(ws, idOf(r), 'approved', { userId: u.hana, permissions: [H.ATTENDANCE.MANAGE] }, { as: 'hr' });
    expect(await HrmsAttendance.findOne({ employeeId: jo._id, date: past(3) }).lean()).toMatchObject({ status: 'remote', source: 'regularized' });
  });

  it('keeps work from home within the monthly limit', async () => {
    await updateHrSettings(ws, { wfhDaysPerMonth: 1 });
    const mon = ahead(1);
    await expect(createRequest(ws, jo, { kind: 'wfh', from: ymd(new Date(localToday().getTime() - DAY)), reason: 'Plumber' }, undefined, u.jo)).rejects.toMatchObject({ statusCode: 400 });
    const r = await createRequest(ws, jo, { kind: 'wfh', from: ymd(mon), to: ymd(mon), reason: 'Plumber visit' }, undefined, u.jo);
    expect(r!.dates.map(ymd)).toEqual([ymd(mon)]);
    const tue = new Date(mon.getTime() + DAY);
    if (ymd(tue).slice(0, 7) === ymd(mon).slice(0, 7)) {
      await expect(createRequest(ws, jo, { kind: 'wfh', from: ymd(tue), reason: 'More' }, undefined, u.jo)).rejects.toMatchObject({ details: expect.objectContaining({ code: 'WFH_LIMIT' }) });
    }
    // A weekend alone is all days off.
    const sat = ahead(6);
    await expect(createRequest(ws, jo, { kind: 'wfh', from: ymd(sat), to: ymd(new Date(sat.getTime() + DAY)), reason: 'x' }, undefined, u.jo)).rejects.toMatchObject({ message: /days off/ });
    await decideRequest(ws, idOf(r), 'approved', { userId: u.dev }, { as: 'manager' });
    expect(await HrmsAttendance.findOne({ employeeId: jo._id, date: mon }).lean()).toMatchObject({ status: 'remote', source: 'regularized' });
    expect((await myRequests(ws, jo)).rules.wfhDaysPerMonth).toBe(1);
  });

  it('a day in a closed payroll month needs HR to allow it, then payroll rights, and is settled in the next run', async () => {
    const day = past(4);
    const period = ymd(day).slice(0, 7);
    await HrmsPayrollRun.create({ taskflowOrganizationId: org, period, status: 'finalized', payslips: [{ employeeId: jo._id, monthlyCtc: 22000, workingDays: 22, lopDays: 1, currency: 'INR' }] });
    await HrmsAttendance.create({ taskflowOrganizationId: org, employeeId: jo._id, date: day, status: 'absent', hoursWorked: 0, source: 'hr' });
    await expect(createRequest(ws, jo, { kind: 'correction', date: ymd(day), reason: 'I was in' }, undefined, u.jo)).rejects.toMatchObject({ details: expect.objectContaining({ code: 'PAYROLL_PERIOD_CLOSED' }) });
    await updateHrSettings(ws, { correctionsInClosedMonths: true });
    const r = await createRequest(ws, jo, { kind: 'correction', date: ymd(day), reason: 'I was in' }, undefined, u.jo);
    expect(r!.closedMonths).toEqual([period]);
    const mid = await decideRequest(ws, idOf(r), 'approved', { userId: u.dev }, { as: 'manager' });
    expect(mid?.stage).toBe('hr');
    await expect(decideRequest(ws, idOf(r), 'approved', { userId: u.hana, permissions: [H.ATTENDANCE.MANAGE] }, { as: 'hr' })).rejects.toMatchObject({ statusCode: 403 });
    await decideRequest(ws, idOf(r), 'approved', { userId: u.hana, permissions: [H.ATTENDANCE.MANAGE, H.PAYROLL.MANAGE] }, { as: 'hr' });
    // The absence paid as loss of pay is now worked: 1,000 back in the next run.
    expect(await HrmsPayrollAdjustment.findOne({ employeeId: jo._id }).lean()).toMatchObject({ period, lopDays: -1, kind: 'arrears', amount: 1000, source: 'attendance' });
  });
});
