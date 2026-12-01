import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import * as shifts from './shifts.service';
import { markAttendance, markAttendanceBulk } from './hrms.service';
import { workingDaysFor } from './policy.service';
import { lossOfPayForMonth } from './lossOfPay';
import { daysNotEmployed } from './payroll.service';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsHoliday } from './models/hrmsPolicy.model';
import { HrmsLeaveRequest } from './models/hrmsLeaveRequest.model';
import { HrmsShift } from './models/hrmsShift.model';
import { ResourceTeam } from '../resources/models/resourceTeam.model';
import { AuditLog } from '../auditLogs/auditLog.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { migrateShiftManageIfNeeded, shiftManageToKeep } from '../../migrations/migrateDataScopes';
import { Role } from '../roles/role.model';
import type { Reach } from './dataScope';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const org = new mongoose.Types.ObjectId();
const ws = String(org);
const hr = String(new mongoose.Types.ObjectId());
const anaUser = new mongoose.Types.ObjectId();
const benUser = new mongoose.Types.ObjectId();
let mongo: MongoMemoryServer;
let ana: { _id: mongoose.Types.ObjectId; location?: string };
let ben: { _id: mongoose.Types.ObjectId };
let team: { _id: mongoose.Types.ObjectId };

// 2027-01-04 is a Monday.
const day = (s: string) => new Date(`${s}T00:00:00Z`);
const MON_WED = { name: 'Night', startTime: '22:00', endTime: '06:00', breakMinutes: 30, workingDays: [1, 2, 3] };
const WEEKENDS = { name: 'Weekend', startTime: '09:00', endTime: '17:00', breakMinutes: 60, workingDays: [0, 6] };
const idOf = (x: unknown) => String((x as { _id: unknown })._id);

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
beforeEach(async () => {
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  await HrmsShift.syncIndexes();
  ana = (await HrmsEmployee.create({ taskflowOrganizationId: org, employeeCode: 'E1', name: 'Ana', userId: anaUser, joinedDate: day('2025-01-01') })).toObject();
  ben = (await HrmsEmployee.create({ taskflowOrganizationId: org, employeeCode: 'E2', name: 'Ben', userId: benUser, joinedDate: day('2025-01-01') })).toObject();
  team = (await ResourceTeam.create({ taskflowOrganizationId: org, name: 'Ops', memberIds: [anaUser, benUser] })).toObject();
});
afterAll(async () => {
  await flushAuditLogs();
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('shift definitions (AUT-56)', () => {
  it('works out crossing midnight, and checks times, break and days', async () => {
    const night = await shifts.createShift(ws, MON_WED, hr);
    expect(night).toMatchObject({ crossesMidnight: true, workingDays: [1, 2, 3] });
    expect((await shifts.listShifts(ws))[0]).toMatchObject({ name: 'Night', minutes: 450, assignments: 0 });
    await expect(shifts.createShift(ws, { ...MON_WED, name: 'X', startTime: '9:00' }, hr)).rejects.toMatchObject({ statusCode: 400 });
    await expect(shifts.createShift(ws, { ...MON_WED, name: 'X', endTime: '22:00' }, hr)).rejects.toMatchObject({ statusCode: 400 });
    await expect(shifts.createShift(ws, { ...MON_WED, name: 'X', breakMinutes: 480 }, hr)).rejects.toMatchObject({ statusCode: 400, message: /break/ });
    await expect(shifts.createShift(ws, { ...MON_WED, name: 'X', workingDays: [] }, hr)).rejects.toMatchObject({ statusCode: 400 });
    await expect(shifts.createShift(ws, { ...MON_WED, name: 'X', crossesMidnight: false }, hr)).rejects.toMatchObject({ statusCode: 400 });
    await expect(shifts.createShift(ws, { ...MON_WED, name: 'night' }, hr)).rejects.toMatchObject({ statusCode: 409 });
  });

  it('audits every change', async () => {
    const s = await shifts.createShift(ws, MON_WED, hr);
    await shifts.updateShift(ws, idOf(s), { breakMinutes: 45 }, hr);
    const a = await shifts.createAssignment(ws, { shiftId: idOf(s), employeeId: idOf(ana), startDate: '2027-01-04' }, hr);
    await shifts.updateAssignment(ws, idOf(a), { endDate: '2027-01-31' }, hr);
    await shifts.deleteAssignment(ws, idOf(a), hr);
    await flushAuditLogs();
    const logs = await AuditLog.find({ action: /^hr\.shift\./ }).sort({ createdAt: 1 }).lean();
    expect(logs.map((l) => l.action)).toEqual(['hr.shift.create', 'hr.shift.update', 'hr.shift.assign', 'hr.shift.assignment_update', 'hr.shift.unassign']);
    expect(logs[1].meta).toMatchObject({ changes: { breakMinutes: { from: 30, to: 45 } } });
    expect(logs[3].meta).toMatchObject({ changes: { endDate: { from: null, to: '2027-01-31' } } });
    expect(String(logs[2].user)).toBe(hr);
  });

  it('deletes an unused shift, keeps one still in use, and retires one used only in the past', async () => {
    const unused = await shifts.createShift(ws, { ...WEEKENDS, name: 'Unused' }, hr);
    expect(await shifts.deleteShift(ws, idOf(unused), hr)).toEqual({ retired: false, deleted: true });
    const s = await shifts.createShift(ws, MON_WED, hr);
    const a = await shifts.createAssignment(ws, { shiftId: idOf(s), employeeId: idOf(ana), startDate: '2020-01-01' }, hr);
    await expect(shifts.deleteShift(ws, idOf(s), hr)).rejects.toMatchObject({ statusCode: 409 });
    await shifts.updateAssignment(ws, idOf(a), { endDate: '2020-12-31' }, hr);
    expect(await shifts.deleteShift(ws, idOf(s), hr)).toEqual({ retired: true, deleted: false });
    // A retired shift is not handed out again.
    await expect(shifts.createAssignment(ws, { shiftId: idOf(s), employeeId: idOf(ben), startDate: '2027-01-04' }, hr)).rejects.toMatchObject({ statusCode: 400, message: /retired/ });
    expect(await shifts.listShifts(ws)).toHaveLength(0);
  });
});

describe('who works which day (AUT-56)', () => {
  it('a person beats their team, which beats the company weekend', async () => {
    const night = await shifts.createShift(ws, MON_WED, hr);
    const weekend = await shifts.createShift(ws, WEEKENDS, hr);
    await shifts.createAssignment(ws, { shiftId: idOf(weekend), teamId: idOf(team), startDate: '2027-01-01' }, hr);
    await shifts.createAssignment(ws, { shiftId: idOf(night), employeeId: idOf(ana), startDate: '2027-01-04', endDate: '2027-01-10' }, hr);
    const r = await shifts.roster(ws, { from: '2027-01-04', days: 7 });
    const anaRow = r.rows.find((x) => x.employeeId === idOf(ana))!;
    const benRow = r.rows.find((x) => x.employeeId === idOf(ben))!;
    expect(anaRow.cells.map((c) => (c.off ? '-' : 'W')).join('')).toBe('WWW----');
    expect(anaRow.cells[0]).toMatchObject({ source: 'person', shiftId: idOf(night) });
    expect(benRow.cells.map((c) => (c.off ? '-' : 'W')).join('')).toBe('-----WW');
    expect(benRow.cells[0]).toMatchObject({ source: 'team', shiftId: idOf(weekend) });
    // After her own assignment ends, Ana is back on the team's shift.
    const later = await shifts.roster(ws, { from: '2027-01-11', days: 1 });
    expect(later.rows.find((x) => x.employeeId === idOf(ana))!.cells[0]).toMatchObject({ source: 'team', off: true });
  });

  it('leave counts the days the person works on their shift', async () => {
    const night = await shifts.createShift(ws, MON_WED, hr);
    await shifts.createAssignment(ws, { shiftId: idOf(night), employeeId: idOf(ana), startDate: '2027-01-01' }, hr);
    // Mon 4 to Fri 8: Ana works Mon–Wed, Ben the company week.
    expect(await workingDaysFor(org, day('2027-01-04'), day('2027-01-08'), undefined, false, ana._id)).toBe(3);
    expect(await workingDaysFor(org, day('2027-01-04'), day('2027-01-08'), undefined, false, ben._id)).toBe(5);
  });

  it('unpaid leave loses pay only on shift days', async () => {
    const night = await shifts.createShift(ws, MON_WED, hr);
    await shifts.createAssignment(ws, { shiftId: idOf(night), employeeId: idOf(ana), startDate: '2027-01-01' }, hr);
    for (const e of [ana, ben]) {
      await HrmsLeaveRequest.create({ taskflowOrganizationId: org, employeeId: e._id, type: 'unpaid', status: 'approved', startDate: day('2027-01-04'), endDate: day('2027-01-10'), days: 5 });
    }
    const lop = await lossOfPayForMonth(org, day('2027-01-01'), day('2027-02-01'));
    expect(lop.get(idOf(ana))).toBe(3);
    expect(lop.get(idOf(ben))).toBe(5);
  });

  it('payroll prorates joiners over their shift days', () => {
    const monWed = (d: string) => ![1, 2, 3].includes(new Date(`${d}T00:00:00Z`).getUTCDay());
    // January 2027 has 12 Mon–Wed days; joining Monday 11th leaves 9 of them.
    const notEmployed = daysNotEmployed({ joinedDate: day('2027-01-11') }, { from: '2027-01-01', last: '2027-01-31' }, { weekendDays: [0, 6], holidays: new Set(), isOff: monWed }, 22);
    expect(notEmployed).toBe(5.5);
  });

  it('attendance defaults hours to the shift length', async () => {
    const night = await shifts.createShift(ws, MON_WED, hr);
    await shifts.createAssignment(ws, { shiftId: idOf(night), employeeId: idOf(ana), startDate: '2027-01-01' }, hr);
    expect(await markAttendance(ws, { employeeId: idOf(ana), date: '2027-01-04', status: 'present' })).toMatchObject({ hoursWorked: 7.5 });
    expect(await markAttendance(ws, { employeeId: idOf(ana), date: '2027-01-05', status: 'half_day' })).toMatchObject({ hoursWorked: 3.75 });
    expect(await markAttendance(ws, { employeeId: idOf(ana), date: '2027-01-06', status: 'present', hoursWorked: 9 })).toMatchObject({ hoursWorked: 9 });
    await markAttendanceBulk(ws, { date: '2027-01-07', status: 'present', employeeIds: [idOf(ana), idOf(ben)] });
    const { HrmsAttendance } = await import('./models/hrmsAttendance.model');
    const rows = await HrmsAttendance.find({ date: day('2027-01-07') }).lean();
    expect(Object.fromEntries(rows.map((a) => [String(a.employeeId), a.hoursWorked]))).toEqual({ [idOf(ana)]: 7.5, [idOf(ben)]: 8 });
  });
});

describe('roster and Me (AUT-56)', () => {
  it('shows holidays and approved leave, and only people within reach', async () => {
    const night = await shifts.createShift(ws, MON_WED, hr);
    await shifts.createAssignment(ws, { shiftId: idOf(night), employeeId: idOf(ana), startDate: '2027-01-01' }, hr);
    await HrmsHoliday.create({ taskflowOrganizationId: org, name: 'Founders Day', date: day('2027-01-05'), optional: false });
    await HrmsLeaveRequest.create({ taskflowOrganizationId: org, employeeId: ana._id, type: 'annual', status: 'approved', startDate: day('2027-01-06'), endDate: day('2027-01-06'), days: 1 });
    const reach: Reach = { level: 'team', employeeIds: new Set([idOf(ana)]), userIds: new Set([String(anaUser)]), departments: [] };
    const r = await shifts.roster(ws, { from: '2027-01-04', days: 7 }, reach);
    expect(r.rows.map((x) => x.employee.name)).toEqual(['Ana']);
    expect(r.dates[0]).toBe('2027-01-04');
    expect(r.rows[0].cells[1]).toMatchObject({ holiday: 'Founders Day' });
    expect(r.rows[0].cells[2]).toMatchObject({ leave: { type: 'annual', halfDay: false } });
    expect(r.shifts.map((s) => s.name)).toEqual(['Night']);
    // Team filter.
    expect((await shifts.roster(ws, { from: '2027-01-04', teamId: idOf(team) })).rows).toHaveLength(2);
    await expect(shifts.roster(ws, { from: '2027-01-04', days: 100 })).rejects.toMatchObject({ statusCode: 400 });

    const mine = await shifts.myShifts(ws, ana, { from: '2027-01-04', days: 7 });
    expect(mine.cells).toHaveLength(7);
    expect(mine.cells[0]).toMatchObject({ source: 'person', off: false });
    expect(mine.shifts[0]).toMatchObject({ name: 'Night', startTime: '22:00', endTime: '06:00' });
  });

  it('scoped HR can only hand out shifts to people (and whole teams) they reach', async () => {
    const night = await shifts.createShift(ws, MON_WED, hr);
    const reach: Reach = { level: 'team', employeeIds: new Set([idOf(ana)]), userIds: new Set([String(anaUser)]), departments: [] };
    await expect(shifts.createAssignment(ws, { shiftId: idOf(night), employeeId: idOf(ben), startDate: '2027-01-04' }, hr, reach)).rejects.toMatchObject({ statusCode: 404 });
    await expect(shifts.createAssignment(ws, { shiftId: idOf(night), teamId: idOf(team), startDate: '2027-01-04' }, hr, reach)).rejects.toMatchObject({ statusCode: 403 });
    await expect(shifts.createAssignment(ws, { shiftId: idOf(night), employeeId: idOf(ana), startDate: '2027-01-04' }, hr, reach)).resolves.toBeTruthy();
    await expect(shifts.createAssignment(ws, { shiftId: idOf(night), employeeId: idOf(ana), teamId: idOf(team), startDate: '2027-01-04' }, hr)).rejects.toMatchObject({ statusCode: 400 });
    await expect(shifts.createAssignment(ws, { shiftId: idOf(night), employeeId: idOf(ana), startDate: '2027-01-04', endDate: '2027-01-01' }, hr)).rejects.toMatchObject({ statusCode: 400 });
    // Team assignments a scoped reader can see: teams with someone they reach.
    await shifts.createAssignment(ws, { shiftId: idOf(night), teamId: idOf(team), startDate: '2027-01-04' }, hr);
    await shifts.createAssignment(ws, { shiftId: idOf(night), employeeId: idOf(ben), startDate: '2027-01-04' }, hr);
    const seen = await shifts.listAssignments(ws, {}, reach);
    expect(seen).toHaveLength(2);
  });
});

describe('shift-manage migration (AUT-56)', () => {
  it('gives shift rights to roles that manage HR policy, once', async () => {
    expect(shiftManageToKeep(['taskflow.hr.policy.manage'])).toEqual(['taskflow.hr.shift.manage']);
    expect(shiftManageToKeep(['taskflow.hr.leave.read'])).toEqual([]);
    expect(shiftManageToKeep(['taskflow.hr.*'])).toEqual([]);
    await Role.create({ name: 'HR Admin', permissions: ['taskflow.hr.policy.manage'] });
    expect((await migrateShiftManageIfNeeded()).roles).toBe(1);
    expect((await Role.findOne({ name: 'HR Admin' }).lean())!.permissions).toContain('taskflow.hr.shift.manage');
    expect(await migrateShiftManageIfNeeded()).toEqual({ roles: 0, users: 0 });
  });
});
