import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { Readable } from 'stream';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { apiRoutes } from '../../routes';
import { errorHandler } from '../../middleware/errorHandler';
import { User } from '../auth/user.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { createToken } from '../apiTokens/apiToken.service';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { forgetAccessRules } from '../auth/accessProfile';
import { Role } from '../roles/role.model';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { ReminderLog } from '../reminders/reminderLog.model';
import { ResourceTeam } from '../resources/models/resourceTeam.model';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsTrainingAssignee, HrmsTrainingCompletion } from './models/hrmsTraining.model';
import { remindTrainings } from './training.service';
import { completionExpiry, coversEmployee, dueOnFor, trainingStatus } from './training';
import { trainingRightsToAdd } from '../../migrations/migrateDataScopes';

const files = new Map<string, { body: Buffer; type: string }>();
jest.mock('../../services/storage', () => {
  const driver = {
    put: async (key: string, body: Buffer, type: string) => void files.set(key, { body, type }),
    get: async (key: string) => (files.has(key) ? { stream: Readable.from([files.get(key)!.body]), ranged: false } : null),
  };
  return {
    getStorage: () => driver,
    locateStoredObject: async (key: string) => (files.has(key) ? { driver, stat: { size: files.get(key)!.body.length, contentType: files.get(key)!.type } } : null),
    readStoredObject: async (key: string) => driver.get(key),
  };
});
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

const TR = { READ: 'taskflow.hr.training.read', MANAGE: 'taskflow.hr.training.manage' };
const EMP = ['taskflow.hr.employee.list', 'taskflow.hr.employee.read'];
const notified = notifyUser as jest.Mock;
let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let org: mongoose.Types.ObjectId;
let teamId = '';
const id: Record<string, string> = {};
const token: Record<string, string> = {};
const PDF = Buffer.from('%PDF-1.4\n%certificate\n');

async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token[who]}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}
async function send(who: string, path: string, fields: Record<string, string>, withFile = true) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  if (withFile) form.append('file', new Blob([new Uint8Array(PDF)], { type: 'application/pdf' }), 'certificate.pdf');
  const res = await fetch(`${base}/api${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token[who]}` }, body: form });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}
const day = (offset: number) => {
  const d = new Date(Date.now() + offset * 86_400_000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const told = () => notified.mock.calls.map(([p]) => String(p.userId)).sort();
const mine = async (who: string) => (await call(who, 'GET', '/me/hr/trainings')).body.data;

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
  files.clear();
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  await ReminderLog.syncIndexes();
  await HrmsTrainingAssignee.syncIndexes();
  org = (await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() }))._id as mongoose.Types.ObjectId;
  const [staff, hr, viewer] = await Role.create([
    { name: 'Staff', permissions: ['taskflow.self.profile.read'] },
    { name: 'HR', permissions: [...EMP, TR.READ, TR.MANAGE, 'taskflow.hr.scope.all', 'taskflow.self.profile.read'] },
    { name: 'L&D viewer', permissions: [...EMP, TR.READ] },
  ]);
  const people: Array<[string, unknown, Record<string, unknown>]> = [
    ['hana', hr._id, { department: 'People' }],
    ['vic', viewer._id, { department: 'People' }],
    ['mia', staff._id, { department: 'Engineering', level: 'Lead' }],
    ['pat', staff._id, { department: 'Engineering', level: 'Junior' }],
    ['sue', staff._id, { department: 'Sales', level: 'Senior' }],
  ];
  for (const [name, roleId, rec] of people) {
    const u = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false, role: 'user', roleId });
    id[name] = String(u._id);
    await OrganizationMember.create({ organization: org, user: u._id, role: 'org_member', status: 'active' });
    token[name] = (await createToken(id[name], String(org), { name: 't' })).token;
    id[`${name}Emp`] = String((await HrmsEmployee.create({ taskflowOrganizationId: org, userId: u._id, employeeCode: name, name, joinedDate: new Date('2025-01-06'), ...rec }))._id);
  }
  await HrmsEmployee.updateOne({ _id: id.patEmp }, { $set: { managerId: id.miaEmp } });
  teamId = String((await ResourceTeam.create({ taskflowOrganizationId: org, name: 'Sales', memberIds: [id.sue] }))._id);
});

afterAll(async () => {
  await flushAuditLogs();
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('training records (AUT-64)', () => {
  it('HR defines a training, assigns it by department, level or team, and the people it reaches are told', async () => {
    expect((await call('vic', 'POST', '/hrms/trainings', { title: 'x', everyone: true })).status).toBe(403);
    expect((await call('hana', 'POST', '/hrms/trainings', { title: 'Nobody' })).body.message).toMatch(/Choose who/);
    const made = await call('hana', 'POST', '/hrms/trainings', { title: 'Secure coding', provider: 'OWASP', mandatory: true, validMonths: 12, dueDays: 30, departments: ['engineering'], teamIds: [teamId] });
    expect(made.status).toBe(201);
    expect(told()).toEqual([id.mia, id.pat, id.sue].sort());
    expect(notified.mock.calls[0][0].title).toMatch(/^Mandatory training for you: Secure coding/);

    // Widening it tells only the people newly reached.
    notified.mockClear();
    await call('hana', 'PATCH', `/hrms/trainings/${made.body.data._id}`, { levels: ['Lead'], employeeIds: [id.hanaEmp] });
    expect(told()).toEqual([]); // Hana made the change herself; Mia already had it
    const detail = (await call('hana', 'GET', `/hrms/trainings/${made.body.data._id}`)).body.data;
    expect(detail.people.map((p: { employee: { name: string } }) => p.employee.name).sort()).toEqual(['hana', 'mia', 'pat', 'sue']);
    expect(detail.people.every((p: { status: string }) => p.status === 'to_do')).toBe(true);
  });

  it('is completed on Me with a certificate, expires after the months it is valid for, and can be taken back', async () => {
    const t = (await call('hana', 'POST', '/hrms/trainings', { title: 'First aid', mandatory: true, validMonths: 24, certificateRequired: true, employeeIds: [id.patEmp] })).body.data;
    expect((await mine('pat')).trainings).toMatchObject([{ training: { title: 'First aid' }, status: 'to_do' }]);
    expect((await mine('sue')).trainings).toEqual([]);

    expect((await send('pat', `/me/hr/trainings/${t._id}/complete`, {}, false)).body.message).toMatch(/certificate/);
    expect((await send('pat', `/me/hr/trainings/${t._id}/complete`, { completedOn: day(3) })).status).toBe(400);
    expect((await send('sue', `/me/hr/trainings/${t._id}/complete`, {})).status).toBe(404);
    const done = await send('pat', `/me/hr/trainings/${t._id}/complete`, { completedOn: '2026-01-31' });
    expect(done.body.data).toMatchObject({ completedOn: '2026-01-31T00:00:00.000Z', expiresOn: '2028-01-31T00:00:00.000Z', certificate: { originalName: 'certificate.pdf' } });
    expect(JSON.stringify(done.body.data)).not.toMatch(/"key"/);
    expect((await mine('pat')).trainings[0]).toMatchObject({ status: 'done' });

    // The certificate opens for the person and for HR; not for someone else.
    const cert = (p: string, who: string) => fetch(`${base}/api${p}`, { headers: { Authorization: `Bearer ${token[who]}` } });
    expect(await (await cert(`/me/hr/training-completions/${done.body.data._id}/certificate`, 'pat')).text()).toContain('%certificate');
    expect((await cert(`/hrms/training-completions/${done.body.data._id}/certificate`, 'hana')).status).toBe(200);
    expect((await cert(`/me/hr/training-completions/${done.body.data._id}/certificate`, 'sue')).status).toBe(404);

    notified.mockClear();
    expect((await call('hana', 'POST', `/hrms/training-completions/${done.body.data._id}/remove`, {})).status).toBe(400);
    await call('hana', 'POST', `/hrms/training-completions/${done.body.data._id}/remove`, { reason: 'Certificate is for someone else' });
    expect(notified.mock.calls[0][0]).toMatchObject({ userId: id.pat, body: 'Certificate is for someone else' });
    expect((await mine('pat')).trainings[0].status).not.toBe('done');

    // HR can record one too, e.g. a classroom session.
    const rec = await send('hana', `/hrms/trainings/${t._id}/completions`, { employeeId: id.patEmp, completedOn: day(-1) });
    expect(rec.status).toBe(201);
    expect((await mine('pat')).history).toHaveLength(1);
  });

  it('shows HR and the manager who is missing mandatory training, and reminds people and managers', async () => {
    const t = (await call('hana', 'POST', '/hrms/trainings', { title: 'Data protection', mandatory: true, validMonths: 12, dueDays: 10, departments: ['Engineering'] })).body.data;
    await call('hana', 'POST', '/hrms/trainings', { title: 'Optional Excel', everyone: true });
    // Mia completed it almost 12 months ago: expiring soon. Pat has not; make Pat's due date pass.
    await send('hana', `/hrms/trainings/${t._id}/completions`, { employeeId: id.miaEmp, completedOn: day(-358) });
    await HrmsTrainingAssignee.updateOne({ trainingId: t._id, employeeId: id.patEmp }, { $set: { since: new Date(Date.now() - 20 * 86_400_000) } });

    const gaps = (await call('hana', 'GET', '/hrms/trainings/mandatory-gaps')).body.data;
    expect(gaps.trainings.map((x: { title: string }) => x.title)).toEqual(['Data protection']);
    expect(gaps.rows.map((r: { employee: { name: string } }) => r.employee.name)).toEqual(['pat']);
    expect(gaps.rows[0].cells[t._id].status).toBe('overdue');
    const all = (await call('hana', 'GET', '/hrms/trainings/mandatory-gaps?missingOnly=false')).body.data;
    expect(all.rows.find((r: { employee: { name: string } }) => r.employee.name === 'mia').cells[t._id].status).toBe('expiring');

    const team = (await call('mia', 'GET', '/me/hr/team')).body.data.training;
    expect(team.rows).toMatchObject([{ employee: { name: 'pat' }, missing: 1 }]);

    const list = (await call('hana', 'GET', '/hrms/trainings')).body.data.trainings.find((x: { title: string }) => x.title === 'Data protection');
    expect(list.counts).toEqual({ assigned: 2, done: 1, missing: 1, overdue: 1 });

    notified.mockClear();
    await remindTrainings();
    const calls = notified.mock.calls.map(([p]) => p);
    expect(calls.find((c) => c.userId === id.pat && /Data protection was due/.test(c.title))).toBeTruthy();
    expect(calls.find((c) => c.userId === id.mia && /pat's mandatory training Data protection/.test(c.title))).toBeTruthy();
    expect(calls.find((c) => c.userId === id.mia && /Your mandatory training Data protection expires/.test(c.title))).toBeTruthy();
    notified.mockClear();
    await remindTrainings();
    expect(notified).not.toHaveBeenCalled();
  });

  it('keeps HR inside their reach and counts completions as history', async () => {
    const t = (await call('hana', 'POST', '/hrms/trainings', { title: 'Induction', everyone: true })).body.data;
    // Vic has no HR scope: only their own record.
    const vic = (await call('vic', 'GET', `/hrms/trainings/${t._id}`)).body.data;
    expect(vic.people.map((p: { employee: { name: string } }) => p.employee.name)).toEqual(['vic']);
    await send('hana', `/hrms/trainings/${t._id}/completions`, { employeeId: id.patEmp }, false);
    expect(await HrmsTrainingCompletion.countDocuments()).toBe(1);
    const { deleteEmployee } = await import('./hrms.service');
    await HrmsEmployee.updateOne({ _id: id.patEmp }, { $set: { status: 'terminated', exitDate: new Date('2026-06-01') } });
    await deleteEmployee(id.patEmp, String(org), null, id.hana);
    expect(await HrmsEmployee.findById(id.patEmp).lean()).toMatchObject({ archivedAt: expect.any(Date) });
  });
});

describe('training rules', () => {
  const today = new Date('2026-12-04T00:00:00Z');
  it('works out status from due date, completion and expiry', () => {
    const due = (d: string) => new Date(`${d}T00:00:00Z`);
    expect(trainingStatus({ dueOn: due('2027-01-30') }, today, 14).status).toBe('to_do');
    expect(trainingStatus({ dueOn: due('2026-12-10') }, today, 14).status).toBe('due_soon');
    expect(trainingStatus({ dueOn: due('2026-12-03') }, today, 14)).toMatchObject({ status: 'overdue', daysLeft: -1 });
    expect(trainingStatus({ dueOn: due('2026-12-03'), latest: { expiresOn: null } }, today, 14).status).toBe('done');
    expect(trainingStatus({ dueOn: today, latest: { expiresOn: due('2026-12-15') } }, today, 14).status).toBe('expiring');
    expect(trainingStatus({ dueOn: today, latest: { expiresOn: due('2026-12-01') } }, today, 14).status).toBe('expired');
  });

  it('counts due dates from when it reached someone or when they joined, and expiry in months', () => {
    expect(dueOnFor(new Date('2026-12-01T09:00:00Z'), new Date('2026-11-01T00:00:00Z'), 30).toISOString().slice(0, 10)).toBe('2026-12-31');
    expect(dueOnFor(new Date('2026-12-01T09:00:00Z'), new Date('2027-01-04T00:00:00Z'), 30).toISOString().slice(0, 10)).toBe('2027-02-03');
    expect(completionExpiry(new Date('2026-08-31T00:00:00Z'), 6)!.toISOString().slice(0, 10)).toBe('2027-02-28');
    expect(completionExpiry(new Date('2026-08-31T00:00:00Z'), 0)).toBeNull();
  });

  it('matches an audience by people, levels and departments (any case) and team members', () => {
    const e = { _id: 'e1', level: 'Senior', department: 'Sales', userId: 'u1' };
    expect(coversEmployee({ levels: ['senior'] }, e, new Set())).toBe(true);
    expect(coversEmployee({ departments: ['Eng'] }, e, new Set())).toBe(false);
    expect(coversEmployee({}, e, new Set(['u1']))).toBe(true);
    expect(coversEmployee({ employeeIds: ['e1'] }, e, new Set())).toBe(true);
  });

  it('gives training rights to roles that already handle employee records', () => {
    expect(trainingRightsToAdd(['taskflow.hr.employee.update'])).toEqual([TR.READ, TR.MANAGE]);
    expect(trainingRightsToAdd(['taskflow.hr.employee.read'])).toEqual([TR.READ]);
    expect(trainingRightsToAdd(['taskflow.hr.*'])).toEqual([]);
  });
});
