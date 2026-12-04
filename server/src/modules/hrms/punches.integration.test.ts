import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import * as punches from './punches.service';
import * as shifts from './shifts.service';
import { employeeHistory, markAttendance } from './hrms.service';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsAttendance } from './models/hrmsAttendance.model';
import { HrmsPunch } from './models/hrmsPunch.model';
import { HrmsSettings } from './models/hrmsPolicy.model';
import { CoreCompanySettings } from '../core/models/coreCompanySettings.model';
import { AuditLog } from '../auditLogs/auditLog.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import type { Reach } from './dataScope';

jest.setTimeout(120_000);

const org = new mongoose.Types.ObjectId();
const ws = String(org);
const hr = String(new mongoose.Types.ObjectId());
const anaUser = String(new mongoose.Types.ObjectId());
let mongo: MongoMemoryServer;
let ana: { _id: mongoose.Types.ObjectId };
let ben: { _id: mongoose.Types.ObjectId };

const day = (s: string) => new Date(`${s}T00:00:00Z`);
/** India is UTC+5:30, so 09:10 there is 03:40 UTC. */
const ist = (ymd: string, hhmm: string) => new Date(new Date(`${ymd}T${hhmm}:00+05:30`).getTime());
const attendance = (e: { _id: unknown }, ymd: string) => HrmsAttendance.findOne({ employeeId: e._id, date: day(ymd) }).lean();

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
beforeEach(async () => {
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  await HrmsPunch.syncIndexes();
  await CoreCompanySettings.create({ taskflowOrganizationId: org, companyName: 'Studio', timezone: 'Asia/Kolkata' });
  await HrmsSettings.create({ taskflowOrganizationId: org, weekendDays: [0, 6], punchGraceMinutes: 10, defaultStartTime: '09:00', defaultEndTime: '17:30' });
  ana = (await HrmsEmployee.create({ taskflowOrganizationId: org, employeeCode: 'E001', name: 'Ana', userId: anaUser, joinedDate: day('2025-01-01') })).toObject();
  ben = (await HrmsEmployee.create({ taskflowOrganizationId: org, employeeCode: 'E002', name: 'Ben', joinedDate: day('2025-01-01') })).toObject();
});
afterAll(async () => {
  await flushAuditLogs();
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('clocking in and out from Me (AUT-58)', () => {
  it('keeps the punches, works out hours and flags leaving early', async () => {
    // Monday 2 Nov 2026.
    const inAt = await punches.clock(ws, ana, 'in', { lat: 9.93, lng: 76.26, accuracy: 25 }, anaUser, ist('2026-11-02', '09:10'));
    expect(inAt).toMatchObject({ day: '2026-11-02', clockedIn: true, timeZone: 'Asia/Kolkata' });
    expect(inAt.punches[0]).toMatchObject({ kind: 'in', source: 'self', time: '09:10', location: { lat: 9.93, lng: 76.26, accuracy: 25 } });
    await expect(punches.clock(ws, ana, 'in', null, anaUser, ist('2026-11-02', '09:20'))).rejects.toMatchObject({ statusCode: 409, message: /already clocked in since 09:10/ });

    const out = await punches.clock(ws, ana, 'out', null, anaUser, ist('2026-11-02', '17:00'));
    expect(out).toMatchObject({ clockedIn: false, workedMinutes: 470 });
    await expect(punches.clock(ws, ana, 'out', null, anaUser, ist('2026-11-02', '17:05'))).rejects.toMatchObject({ statusCode: 409 });
    await expect(punches.clock(ws, ana, 'sideways', null, anaUser)).rejects.toMatchObject({ statusCode: 400 });

    // 09:10 is within the 10 minutes' grace; 17:00 is half an hour before 17:30.
    expect(await attendance(ana, '2026-11-02')).toMatchObject({ status: 'present', workedMinutes: 470, hoursWorked: 7.83, punchCount: 2, punchFlags: ['early'], lateMinutes: 0, earlyMinutes: 30 });
    expect(await employeeHistory(org, ana._id)).toContain('clock punches');

    // Marking the day present without hours keeps the hours the punches worked out.
    await markAttendance(ws, { employeeId: String(ana._id), date: '2026-11-02', status: 'remote' });
    expect(await attendance(ana, '2026-11-02')).toMatchObject({ status: 'remote', hoursWorked: 7.83 });
  });

  it('counts an overnight shift’s morning punch on the night it started', async () => {
    const night = await shifts.createShift(ws, { name: 'Night', startTime: '22:00', endTime: '06:00', breakMinutes: 0, workingDays: [1, 2, 3, 4, 5] }, hr);
    await shifts.createAssignment(ws, { shiftId: String((night as { _id: unknown })._id), employeeId: String(ana._id), startDate: '2026-11-01' }, hr);
    await punches.clock(ws, ana, 'in', null, anaUser, ist('2026-11-02', '22:20'));
    const out = await punches.clock(ws, ana, 'out', null, anaUser, ist('2026-11-03', '06:00'));
    expect(out.day).toBe('2026-11-02');
    expect(await attendance(ana, '2026-11-02')).toMatchObject({ workedMinutes: 460, punchFlags: ['late'], lateMinutes: 20 });
    expect(await attendance(ana, '2026-11-03')).toBeNull();
  });
});

describe('importing device punches (AUT-58)', () => {
  const CSV = [
    'Employee Code,Punch Time,Direction',
    'E001,02/11/2026 09:30,IN',
    'e001,02/11/2026 18:00,OUT',
    'E002,02/11/2026 08:55,IN',
    'E999,02/11/2026 09:00,IN',
    'E002,not a date,IN',
    'E001,02/11/2026 09:30,IN',
  ].join('\n');

  it('previews matches, unmatched and unreadable rows, then imports once', async () => {
    const preview = await punches.previewPunchImport(ws, { csv: CSV, dateOrder: 'DMY' });
    expect(preview).toMatchObject({ rows: 6, readable: 5, matched: 3, toImport: 3, alreadyImported: 1, unmatchedCount: 1, invalidCount: 1 });
    expect(preview.unmatched).toEqual([{ row: 5, code: 'E999', reason: 'No employee with this code' }]);
    expect(preview.invalid).toMatchObject([{ row: 6, code: 'E002', reason: 'Unreadable date or time' }]);
    expect(preview.employees).toEqual([
      { employeeId: String(ana._id), name: 'Ana', code: 'E001', punches: 2 },
      { employeeId: String(ben._id), name: 'Ben', code: 'E002', punches: 1 },
    ]);
    expect(await HrmsPunch.countDocuments()).toBe(0);

    const done = await punches.importPunches(ws, { csv: CSV, dateOrder: 'DMY', fileName: 'nov.csv' }, hr);
    expect(done).toMatchObject({ created: 3 });
    expect(await attendance(ana, '2026-11-02')).toMatchObject({ workedMinutes: 510, punchFlags: ['late'], lateMinutes: 30 });
    // Ben clocked in but never out.
    expect(await attendance(ben, '2026-11-02')).toMatchObject({ punchFlags: ['missing_out'], punchCount: 1 });

    // The same file again changes nothing.
    const again = await punches.importPunches(ws, { csv: CSV, dateOrder: 'DMY', fileName: 'nov.csv' }, hr);
    expect(again).toMatchObject({ created: 0, toImport: 0 });
    expect(await HrmsPunch.countDocuments()).toBe(3);

    const flagged = await punches.punchExceptions(ws, { from: '2026-11-01', to: '2026-11-30' });
    expect(flagged.map((a) => (a.employeeId as { name: string }).name).sort()).toEqual(['Ana', 'Ben']);
    expect(await punches.punchExceptions(ws, { flag: 'missing_out' })).toHaveLength(1);
    await flushAuditLogs();
    expect(await AuditLog.countDocuments({ action: 'hr.punch.import' })).toBe(2);
  });

  it('reads headerless tab-separated device logs', async () => {
    const attlog = ['  E001\t2026-11-03 09:00:12\t1\t0\t1\t0', '  E001\t2026-11-03 17:45:03\t1\t1\t1\t0'].join('\n');
    const done = await punches.importPunches(ws, { csv: attlog }, hr);
    expect(done).toMatchObject({ created: 2, invalidCount: 0 });
    expect(await attendance(ana, '2026-11-03')).toMatchObject({ workedMinutes: 525, punchFlags: [] });
  });

  it('only matches people within the importer’s HR access', async () => {
    const reach: Reach = { level: 'team', employeeIds: new Set([String(ana._id)]), userIds: new Set(), departments: [] };
    const preview = await punches.previewPunchImport(ws, { csv: CSV, dateOrder: 'DMY' }, reach);
    expect(preview.unmatched).toContainEqual({ row: 4, code: 'E002', reason: 'Outside your HR access' });
    expect(preview.employees.map((e) => e.name)).toEqual(['Ana']);
  });

  it('refuses files it cannot read', async () => {
    await expect(punches.previewPunchImport(ws, { csv: 'Name,Shoe size\nAna,6' })).rejects.toMatchObject({ statusCode: 400, message: /No employee code column/ });
    await expect(punches.previewPunchImport(ws, { csv: '' })).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe('correcting punches (AUT-58)', () => {
  it('needs a reason, keeps the earlier time, recalculates the day and is audited', async () => {
    await punches.importPunches(ws, { csv: 'Employee Code,Timestamp\nE001,2026-11-02 09:40\nE001,2026-11-02 17:30' }, hr);
    const [first] = await punches.listPunches(ws, { employeeId: String(ana._id) }).then((l) => l.sort((a, b) => +new Date(a.at) - +new Date(b.at)));
    expect(await attendance(ana, '2026-11-02')).toMatchObject({ punchFlags: ['late'], lateMinutes: 40 });

    await expect(punches.correctPunch(ws, String(first._id), { at: '2026-11-02T09:00' }, hr)).rejects.toMatchObject({ statusCode: 400, message: /reason/ });
    const fixed = await punches.correctPunch(ws, String(first._id), { at: '2026-11-02T09:00', reason: 'Device clock was 40 minutes fast' }, hr);
    expect(fixed).toMatchObject({ time: '09:00', corrections: [{ reason: 'Device clock was 40 minutes fast' }] });
    expect(await attendance(ana, '2026-11-02')).toMatchObject({ workedMinutes: 510, punchFlags: [] });

    const added = await punches.addPunch(ws, { employeeId: String(ana._id), at: '2026-11-03T09:00', kind: 'in', reason: 'Forgot to clock in' }, hr);
    expect(added).toMatchObject({ source: 'hr', kind: 'in', reason: 'Forgot to clock in' });
    expect(await attendance(ana, '2026-11-03')).toMatchObject({ punchFlags: ['missing_out'] });
    await expect(punches.addPunch(ws, { employeeId: String(ana._id), at: '2026-11-03T18:00', reason: '' }, hr)).rejects.toMatchObject({ statusCode: 400 });

    await expect(punches.voidPunch(ws, String(added._id), {}, hr)).rejects.toMatchObject({ statusCode: 400 });
    await punches.voidPunch(ws, String(added._id), { reason: 'Was on leave' }, hr);
    expect(await attendance(ana, '2026-11-03')).toMatchObject({ punchCount: 0, punchFlags: [], workedMinutes: null });
    expect(await punches.listPunches(ws, { employeeId: String(ana._id), from: '2026-11-03', to: '2026-11-03' })).toHaveLength(0);
    expect(await punches.listPunches(ws, { employeeId: String(ana._id), from: '2026-11-03', to: '2026-11-03', includeVoided: 'true' })).toHaveLength(1);

    await flushAuditLogs();
    const logs = await AuditLog.find({ action: /^hr\.punch\.(correct|add|void)$/ }).sort({ createdAt: 1 }).lean();
    expect(logs.map((l) => l.action)).toEqual(['hr.punch.correct', 'hr.punch.add', 'hr.punch.void']);
    expect(logs[0].meta).toMatchObject({ reason: 'Device clock was 40 minutes fast', to: { at: '2026-11-02T03:30:00.000Z' } });
  });

  it('does not let scoped HR correct people outside their reach', async () => {
    await punches.importPunches(ws, { csv: 'Employee Code,Timestamp\nE002,2026-11-02 09:00' }, hr);
    const [p] = await punches.listPunches(ws, { employeeId: String(ben._id) });
    const reach: Reach = { level: 'team', employeeIds: new Set([String(ana._id)]), userIds: new Set(), departments: [] };
    await expect(punches.correctPunch(ws, String(p._id), { at: '2026-11-02T09:30', reason: 'x' }, hr, reach)).rejects.toMatchObject({ statusCode: 404 });
    await expect(punches.voidPunch(ws, String(p._id), { reason: 'x' }, hr, reach)).rejects.toMatchObject({ statusCode: 404 });
    await expect(punches.addPunch(ws, { employeeId: String(ben._id), at: '2026-11-02T18:00', reason: 'x' }, hr, reach)).rejects.toMatchObject({ statusCode: 404 });
    expect(await punches.listPunches(ws, {}, reach)).toHaveLength(0);
  });
});
