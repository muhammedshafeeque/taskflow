import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { apiRoutes } from '../../routes';
import { errorHandler } from '../../middleware/errorHandler';
import { User } from '../auth/user.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { createToken } from '../apiTokens/apiToken.service';
import { AuditLog } from '../auditLogs/auditLog.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { forgetAccessRules } from '../auth/accessProfile';
import { Role } from '../roles/role.model';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsJobChange } from './models/hrmsJobChange.model';
import { remindProbations } from './probation.service';
import { ReminderLog } from '../reminders/reminderLog.model';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

const EMP = ['taskflow.hr.employee.list', 'taskflow.hr.employee.read', 'taskflow.hr.employee.update', 'taskflow.hr.employee.create', 'taskflow.hr.scope.all'];
const notified = notifyUser as jest.Mock;
let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let org: mongoose.Types.ObjectId;
const id: Record<string, string> = {};
const token: Record<string, string> = {};

async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token[who]}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}
// A day on the server's calendar, as HR enters it (AUT-54).
const day = (offset: number) => {
  const d = new Date(Date.now() + offset * 86_400_000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const asDay = (offset: number) => new Date(`${day(offset)}T00:00:00Z`);
const pat = async () => (await HrmsEmployee.findById(id.patEmp).lean())!;
const team = (who: string, action: string, body: Record<string, unknown> = {}) => call(who, 'POST', `/me/hr/team/probation/${id.patEmp}/${action}`, body);
const hrDo = (who: string, action: string, body: Record<string, unknown> = {}) => call(who, 'POST', `/hrms/employees/${id.patEmp}/probation/${action}`, body);
const recipients = () => notified.mock.calls.map(([p]) => String(p.userId));

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/api', apiRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(async () => {
  forgetAccessRules();
  notified.mockClear();
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  await ReminderLog.syncIndexes();
  org = (await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() }))._id as mongoose.Types.ObjectId;
  const [dev, hr, head, own] = await Role.create([
    { name: 'Developer', permissions: ['taskflow.self.profile.read'] },
    { name: 'HR', permissions: [...EMP, 'taskflow.hr.job_change.request'] },
    { name: 'HR head', permissions: [...EMP, 'taskflow.hr.job_change.request', 'taskflow.hr.job_change.approve'] },
    { name: 'HR own', permissions: ['taskflow.hr.employee.list', 'taskflow.hr.employee.update', 'taskflow.hr.job_change.request'] },
  ]);
  const people: Array<[string, unknown, Record<string, unknown> | null]> = [
    ['hana', hr._id, { designation: 'HR Executive' }],
    ['henry', head._id, { designation: 'Head of HR' }],
    ['olga', own._id, null],
    ['mia', dev._id, { designation: 'Engineering Manager' }],
    ['pat', dev._id, { designation: 'Engineer', status: 'probation' }],
  ];
  for (const [name, roleId, hrRecord] of people) {
    const u = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false, role: 'user', roleId });
    id[name] = String(u._id);
    await OrganizationMember.create({ organization: org, user: u._id, role: 'org_member', status: 'active' });
    token[name] = (await createToken(id[name], String(org), { name: 't' })).token;
    if (hrRecord) id[`${name}Emp`] = String((await HrmsEmployee.create({ taskflowOrganizationId: org, userId: u._id, employeeCode: name, name, joinedDate: new Date(`${day(-170)}T00:00:00Z`), ...hrRecord }))._id);
  }
  await HrmsEmployee.updateOne({ _id: id.patEmp }, { $set: { managerId: id.miaEmp, probationEndDate: asDay(10) } });
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  await flushAuditLogs();
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('probation end dates (AUT-61)', () => {
  it('come from the HR settings length, can be set per person, and changes are audited', async () => {
    const made = await call('hana', 'POST', '/hrms/employees', { name: 'Nia', employeeCode: 'N1', status: 'probation', joinedDate: '2026-08-31' });
    expect(made.status).toBe(201);
    expect(made.body.data.probationEndDate.slice(0, 10)).toBe('2027-02-28');

    const own = await call('hana', 'POST', '/hrms/employees', { name: 'Oli', employeeCode: 'O1', status: 'probation', joinedDate: '2026-08-31', probationEndDate: '2026-11-30' });
    expect(own.body.data.probationEndDate.slice(0, 10)).toBe('2026-11-30');
    const active = await call('hana', 'POST', '/hrms/employees', { name: 'Ari', employeeCode: 'A1', joinedDate: '2026-08-31' });
    expect(active.body.data.probationEndDate).toBeNull();

    const moved = await call('hana', 'PATCH', `/hrms/employees/${made.body.data._id}`, { probationEndDate: '2027-03-15' });
    expect(moved.status).toBe(200);
    expect(moved.body.data.probationEndDate.slice(0, 10)).toBe('2027-03-15');
    expect((await call('hana', 'PATCH', `/hrms/employees/${made.body.data._id}`, { probationEndDate: '2026-01-01' })).status).toBe(400);
    await flushAuditLogs();
    expect(await AuditLog.findOne({ action: 'hr.probation.date_changed' }).lean()).toMatchObject({ meta: { from: '2027-02-28', to: '2027-03-15' } });
  });
});

describe('the manager decides (AUT-61)', () => {
  it('confirms through the job change flow, so it is approved and lands in history', async () => {
    expect((await team('pat', 'confirm')).status).toBe(403); // not their own
    expect((await hrDo('olga', 'confirm')).status).toBe(404); // HR access that does not reach Pat

    const asked = await team('mia', 'confirm', { note: 'Great first months' });
    expect(asked.status).toBe(200);
    expect(asked.body.data).toMatchObject({ kind: 'confirmation', status: 'pending', to: { status: 'active' }, reason: 'Great first months' });
    expect((await pat()).status).toBe('probation');
    expect((await team('mia', 'confirm')).status).toBe(409);
    expect((await team('mia', 'extend', { until: day(40), reason: 'More time' })).status).toBe(409);
    // HR approvers are asked.
    expect(recipients()).toContain(id.henry);

    const approved = await call('henry', 'POST', `/hrms/job-changes/${asked.body.data._id}/decision`, { decision: 'approve' });
    expect(approved.status).toBe(200);
    expect(approved.body.data).toMatchObject({ status: 'applied', from: { status: 'probation' }, to: { status: 'active' } });
    const now = await pat();
    expect(now.status).toBe('active');
    expect(now.probationEndDate).toBeTruthy(); // kept as a record

    const history = await call('henry', 'GET', `/hrms/employees/${id.patEmp}/history`);
    expect(history.body.data.changes.map((c: { kind: string }) => c.kind)).toEqual(['confirmation']);
    expect((await team('mia', 'confirm')).status).toBe(409); // no longer on probation
  });

  it('extends with a later date and a reason, kept with every earlier extension', async () => {
    expect((await team('mia', 'extend', { until: day(40) })).status).toBe(400);
    expect((await team('mia', 'extend', { until: day(5), reason: 'x' })).status).toBe(400); // not after the current end
    const first = await team('mia', 'extend', { until: day(40), reason: 'Needs more time on the payments work' });
    expect(first.status).toBe(200);
    expect((await hrDo('hana', 'extend', { until: day(70), reason: 'Second review' })).status).toBe(200);
    const p = await pat();
    expect(p.probationEndDate?.toISOString().slice(0, 10)).toBe(day(70));
    expect(p.probationExtensions?.map((x) => [x.from?.toISOString().slice(0, 10), x.to.toISOString().slice(0, 10), x.reason])).toEqual([
      [day(10), day(40), 'Needs more time on the payments work'],
      [day(40), day(70), 'Second review'],
    ]);
    expect(recipients()).toContain(id.pat);
    await flushAuditLogs();
    expect(await AuditLog.countDocuments({ action: 'hr.probation.extend' })).toBe(2);
  });

  it('ends the employment with a reason; HR hear about it and waiting changes are cancelled', async () => {
    const change = await HrmsJobChange.create({ taskflowOrganizationId: org, employeeId: id.patEmp, kind: 'transfer', to: { department: 'Ops' }, effectiveDate: asDay(20), requestedBy: id.hana });
    expect((await team('mia', 'end', {})).status).toBe(400);
    expect((await team('mia', 'end', { reason: 'x', exitDate: day(-3) })).status).toBe(400);
    const ended = await team('mia', 'end', { reason: 'Did not meet the role expectations', exitDate: day(7) });
    expect(ended.status).toBe(200);
    expect(await pat()).toMatchObject({ status: 'terminated', exitReason: 'Probation not confirmed: Did not meet the role expectations' });
    expect((await pat()).exitDate?.toISOString().slice(0, 10)).toBe(day(7));
    expect((await HrmsJobChange.findById(change._id).lean())?.status).toBe('cancelled');
    expect(recipients()).toEqual(expect.arrayContaining([id.hana, id.henry]));
    expect((await hrDo('hana', 'end', { reason: 'x' })).status).toBe(409);
  });
});

describe('HR lists and reminders (AUT-61)', () => {
  it('lists overdue probations first, with counts, within HR reach', async () => {
    const late = await HrmsEmployee.create({ taskflowOrganizationId: org, employeeCode: 'L1', name: 'Lou', status: 'probation', joinedDate: asDay(-200), probationEndDate: asDay(-4) });
    await HrmsEmployee.create({ taskflowOrganizationId: org, employeeCode: 'F1', name: 'Fay', status: 'probation', joinedDate: asDay(-10), probationEndDate: asDay(120) });
    const list = await call('hana', 'GET', '/hrms/probation');
    expect(list.status).toBe(200);
    expect(list.body.data.rows.map((r: { name: string; state: string; daysLeft: number }) => [r.name, r.state, r.daysLeft])).toEqual([
      ['Lou', 'overdue', -4],
      ['pat', 'due_soon', 10],
      ['Fay', 'on_track', 120],
    ]);
    expect(list.body.data.counts).toEqual({ overdue: 1, dueSoon: 1, total: 3 });
    expect(list.body.data.rows[1].manager).toMatchObject({ name: 'mia' });
    expect((await call('olga', 'GET', '/hrms/probation')).body.data.rows).toEqual([]);
    expect((await call('pat', 'GET', '/hrms/probation')).status).toBe(403);
    // The manager sees their own report under My team.
    const mine = await call('mia', 'GET', '/me/hr/team');
    expect(mine.body.data.probation.map((r: { name: string }) => r.name)).toEqual(['pat']);
    expect(String(late._id)).toBeTruthy();
  });

  it('reminds the manager and reaching HR once before the end, then weekly while overdue', async () => {
    expect(await remindProbations()).toBe(1);
    const to = recipients();
    expect(to).toEqual(expect.arrayContaining([id.mia, id.hana, id.henry]));
    expect(to).not.toContain(id.olga);
    expect(to).not.toContain(id.pat);
    expect(notified.mock.calls[0][0]).toMatchObject({ eventKey: 'hr_probation_due', title: "pat's probation ends in 10 days" });
    expect(await remindProbations()).toBe(0);

    // Overdue: again, once a week.
    await HrmsEmployee.updateOne({ _id: id.patEmp }, { $set: { probationEndDate: asDay(-2) } });
    notified.mockClear();
    expect(await remindProbations()).toBe(1);
    expect(notified.mock.calls[0][0].title).toBe("pat's probation ended 2 days ago");
    expect(await remindProbations()).toBe(0);
    expect(await remindProbations(new Date(Date.now() + 7 * 86_400_000))).toBe(1);

    // Not while a confirmation waits.
    await HrmsEmployee.updateOne({ _id: id.patEmp }, { $set: { probationEndDate: asDay(3) } });
    await team('mia', 'confirm');
    expect(await remindProbations()).toBe(0);
  });
});
