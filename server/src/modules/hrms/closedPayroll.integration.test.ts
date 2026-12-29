/**
 * AUT-179: leave and attendance in a month whose payroll is closed need payroll manage and a confirmed reason, and the
 * loss-of-pay difference is settled in the next run.
 * AUT-180: marking your own attendance never replaces HR's mark or approved leave, and hours stay within the shift.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { User } from '../auth/user.model';
import { Role } from '../roles/role.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { createToken } from '../apiTokens/apiToken.service';
import { authMiddleware } from '../../middleware/auth.middleware';
import { errorHandler } from '../../middleware/errorHandler';
import { selfServiceRouter } from '../me/selfService.routes';
import { hrmsRoutes } from './hrms.routes';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsAttendance } from './models/hrmsAttendance.model';
import { HrmsLeaveRequest } from './models/hrmsLeaveRequest.model';
import { HrmsPayrollRun } from './models/hrmsPayroll.model';
import { HrmsPayrollAdjustment } from './models/hrmsPayrollAdjustment.model';
import { generatePayrollRun, setPayrollRunStatus } from './payroll.service';
import { periodsBetween } from './closedPeriod';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let org: mongoose.Types.ObjectId;
const emp: Record<string, string> = {};
const uid: Record<string, string> = {};
const token: Record<string, string> = {};
const call = async (who: string, method: string, path: string, body?: unknown) => {
  const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token[who]}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json()) as { message?: string; data?: any } };
};
const today = () => new Date().toISOString().slice(0, 10);
const DAY_RATE = 454.55; // 10,000 a month (all earnings) over 22 working days

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/me/hr', authMiddleware, selfServiceRouter);
  app.use('/hrms', hrmsRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  await HrmsAttendance.syncIndexes();
  org = (await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() }))._id as mongoose.Types.ObjectId;
  const scope = 'taskflow.hr.scope.all';
  const hr = await Role.create({ name: 'HR', permissions: ['taskflow.hr.attendance.manage', 'taskflow.hr.attendance.read', 'taskflow.hr.leave.manage', 'taskflow.hr.leave.read', scope] });
  const pay = await Role.create({
    name: 'Payroll',
    permissions: ['taskflow.hr.attendance.manage', 'taskflow.hr.attendance.read', 'taskflow.hr.leave.manage', 'taskflow.hr.leave.read', 'taskflow.hr.payroll.manage', 'taskflow.hr.payroll.read', scope],
  });
  const staff = await Role.create({ name: 'Staff', permissions: ['taskflow.self.attendance.mark'] });
  for (const name of ['hana', 'pam', 'jo', 'dev']) {
    const roleId = name === 'hana' ? hr._id : name === 'pam' ? pay._id : staff._id;
    const user = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false, roleId });
    uid[name] = String(user._id);
    await OrganizationMember.create({ organization: org, user: user._id, role: 'org_member', status: 'active' });
    token[name] = (await createToken(String(user._id), String(org), { name: 't' })).token;
    emp[name] = String(
      (await HrmsEmployee.create({ taskflowOrganizationId: org, userId: user._id, employeeCode: name, name, joinedDate: new Date('2025-01-01'), status: 'active', annualCtc: 120000, currency: 'USD' }))._id
    );
  }
});
afterAll(async () => {
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('own attendance in Me (AUT-180)', () => {
  it("doesn't replace HR's mark, and says how to get it changed", async () => {
    expect((await call('hana', 'POST', '/hrms/attendance', { employeeId: emp.jo, date: today(), status: 'absent' })).status).toBe(201);
    const row = await HrmsAttendance.findOne({ employeeId: emp.jo }).lean();
    expect(row).toMatchObject({ source: 'hr', status: 'absent' });
    expect(String(row!.markedBy)).toBe(uid.hana);

    const res = await call('jo', 'POST', '/me/hr/attendance', { status: 'present', hoursWorked: 20, date: today() });
    expect(res.status).toBe(409);
    expect(res.body.data.code).toBe('ATTENDANCE_SET_BY_HR');
    expect(res.body.message).toMatch(/ask for a correction from Me → Attendance/);
    expect((await HrmsAttendance.findOne({ employeeId: emp.jo }).lean())!.status).toBe('absent');
  });

  it('keeps hours within the shift and records who marked it', async () => {
    const over = await call('dev', 'POST', '/me/hr/attendance', { status: 'present', hoursWorked: 20, date: today() });
    expect(over.status).toBe(400);
    expect(over.body.data).toMatchObject({ code: 'HOURS_OVER_SHIFT', max: 8 });
    const ok = await call('dev', 'POST', '/me/hr/attendance', { status: 'present', hoursWorked: 6, date: today() });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ status: 'present', hoursWorked: 6, source: 'self', markedBy: uid.dev });
    // Their own mark they can change again.
    expect((await call('dev', 'POST', '/me/hr/attendance', { status: 'remote', date: today() })).body.data).toMatchObject({ status: 'remote', hoursWorked: 8 });
    // A half day is half the shift at most.
    expect((await call('dev', 'POST', '/me/hr/attendance', { status: 'half_day', hoursWorked: 5, date: today() })).status).toBe(400);
  });

  it("doesn't turn a day of approved leave into a working day", async () => {
    const d = new Date(`${today()}T00:00:00Z`);
    await HrmsLeaveRequest.create({ taskflowOrganizationId: org, employeeId: emp.jo, type: 'annual', status: 'approved', startDate: d, endDate: d, days: 1 });
    const res = await call('jo', 'POST', '/me/hr/attendance', { status: 'present', date: today() });
    expect(res.status).toBe(409);
    expect(res.body.data.code).toBe('ATTENDANCE_ON_LEAVE');
    await HrmsLeaveRequest.updateMany({}, { $set: { halfDay: true } });
    expect((await call('jo', 'POST', '/me/hr/attendance', { status: 'half_day', date: today() })).status).toBe(200);
  });
});

describe('closed payroll months (AUT-179)', () => {
  async function closeNovember() {
    await HrmsPayrollRun.create({
      taskflowOrganizationId: org,
      period: '2026-11',
      status: 'finalized',
      payslips: ['jo', 'dev'].map((n) => ({ employeeId: emp[n], name: n, currency: 'USD', monthlyCtc: 10000, workingDays: 22, lopDays: 0, earnings: [], deductions: [] })),
    });
  }

  it('lists every month a date range touches', () => {
    expect(periodsBetween(new Date('2026-11-28'), new Date('2027-01-03'))).toEqual(['2026-11', '2026-12', '2027-01']);
  });

  it('needs payroll manage, a yes and a reason, then records the difference both ways', async () => {
    await closeNovember();
    const mark = (who: string, body: Record<string, unknown>) => call(who, 'POST', '/hrms/attendance', { employeeId: emp.jo, date: '2026-11-10', ...body });

    const hr = await mark('hana', { status: 'absent' });
    expect(hr.status).toBe(409);
    expect(hr.body.data).toMatchObject({ code: 'PAYROLL_PERIOD_CLOSED', periods: ['2026-11'] });
    expect(hr.body.message).toMatch(/Payroll for Nov 2026 is closed. Ask someone who manages payroll/);

    const noYes = await mark('pam', { status: 'absent' });
    expect(noYes.status).toBe(409);
    expect(noYes.body.data.needsConfirmation).toBe(true);
    expect((await mark('pam', { status: 'absent', payrollClosed: { confirm: true, reason: '' } })).status).toBe(400);
    expect(await HrmsAttendance.countDocuments()).toBe(0);

    expect((await mark('pam', { status: 'absent', payrollClosed: { confirm: true, reason: 'Missed absence' } })).status).toBe(201);
    let adj = await HrmsPayrollAdjustment.find().sort({ createdAt: 1 }).lean();
    expect(adj).toHaveLength(1);
    expect(adj[0]).toMatchObject({ period: '2026-11', lopDays: 1, kind: 'recovery', amount: DAY_RATE, reason: 'Missed absence', source: 'attendance', status: 'pending' });

    // Marking it absent again changes nothing more.
    await mark('pam', { status: 'absent', payrollClosed: { confirm: true, reason: 'Again' } });
    expect(await HrmsPayrollAdjustment.countDocuments()).toBe(1);

    // Back to present: the day is refunded.
    await mark('pam', { status: 'present', payrollClosed: { confirm: true, reason: 'Was in office after all' } });
    adj = await HrmsPayrollAdjustment.find().sort({ createdAt: 1 }).lean();
    expect(adj.map((a) => [a.kind, a.lopDays, a.amount])).toEqual([['recovery', 1, DAY_RATE], ['arrears', -1, DAY_RATE]]);

    // Open months are as before.
    expect((await call('hana', 'POST', '/hrms/attendance', { employeeId: emp.jo, date: '2026-12-10', status: 'absent' })).status).toBe(201);
  });

  it('settles back-dated unpaid leave approved after payroll, in the next run, then marks it paid', async () => {
    await closeNovember();
    const leave = { employeeId: emp.dev, type: 'unpaid', startDate: '2026-11-05', endDate: '2026-11-05' };
    expect((await call('hana', 'POST', '/hrms/leave', leave)).status).toBe(409);
    const created = await call('pam', 'POST', '/hrms/leave', { ...leave, payrollClosed: { confirm: true, reason: 'Late request' } });
    expect(created.status).toBe(201);
    // Still pending: nothing to settle yet.
    expect(await HrmsPayrollAdjustment.countDocuments()).toBe(0);
    const decide = (who: string, body: Record<string, unknown>) => call(who, 'PATCH', `/hrms/leave/${created.body.data._id}/decision`, body);
    expect((await decide('pam', { status: 'approved' })).status).toBe(409);
    expect((await decide('pam', { status: 'approved', payrollClosed: { confirm: true, reason: 'Approved late' } })).status).toBe(200);
    const [adj] = await HrmsPayrollAdjustment.find().lean();
    expect(adj).toMatchObject({ employeeId: new mongoose.Types.ObjectId(emp.dev), lopDays: 1, kind: 'recovery', source: 'leave', reason: 'Approved late' });

    const run = await generatePayrollRun(String(org), '2026-12', uid.pam);
    const slip = run!.payslips.find((p) => String(p.employeeId) === emp.dev)!;
    expect(slip.deductions).toContainEqual({ name: 'Adjustment for Nov 2026: 1 LOP day', amount: DAY_RATE });
    expect(slip.net).toBe(10000 - DAY_RATE);
    expect(String((await HrmsPayrollAdjustment.findById(adj._id).lean())!.payrollRunId)).toBe(String(run!._id));
    // Recalculating the draft keeps it once.
    const again = await generatePayrollRun(String(org), '2026-12', uid.pam);
    expect(again!.payslips.find((p) => String(p.employeeId) === emp.dev)!.deductions.filter((d) => d.name?.startsWith('Adjustment'))).toHaveLength(1);

    await setPayrollRunStatus(String(org), String(run!._id), 'finalized', uid.hana);
    expect((await HrmsPayrollAdjustment.findById(adj._id).lean())!.status).toBe('applied');
    expect((await call('pam', 'GET', '/hrms/payroll/adjustments?status=applied')).body.data).toHaveLength(1);
  });
});
