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
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsGrievance, HrmsWarning } from './models/hrmsCases.model';
import { AuditLog } from '../auditLogs/auditLog.model';
import { deleteEmployee } from './hrms.service';
import { caseRightsToAdd } from '../../migrations/migrateDataScopes';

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

const D = { READ: 'taskflow.hr.discipline.read', MANAGE: 'taskflow.hr.discipline.manage' };
const GRIEVE = 'taskflow.hr.grievance.manage';
const EMP = ['taskflow.hr.employee.list', 'taskflow.hr.employee.read'];
const SELF = 'taskflow.self.profile.read';
const notified = notifyUser as jest.Mock;
let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let org: mongoose.Types.ObjectId;
const id: Record<string, string> = {};
const token: Record<string, string> = {};
const PDF = Buffer.from('%PDF-1.4\n%letter\n');

async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token[who]}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}
async function send(who: string, path: string, fields: Record<string, string>, withFile = true) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  if (withFile) form.append('file', new Blob([new Uint8Array(PDF)], { type: 'application/pdf' }), 'letter.pdf');
  const res = await fetch(`${base}/api${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token[who]}` }, body: form });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}
const told = () => notified.mock.calls.map(([p]) => String(p.userId)).sort();
const mine = async (who: string) => (await call(who, 'GET', '/me/hr/cases')).body.data;
const audits = async (action: string) => {
  await flushAuditLogs();
  return AuditLog.countDocuments({ action });
};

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
  org = (await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() }))._id as mongoose.Types.ObjectId;
  const [staff, hr, viewer] = await Role.create([
    { name: 'Staff', permissions: [SELF] },
    { name: 'HR', permissions: [...EMP, D.READ, D.MANAGE, GRIEVE, 'taskflow.hr.scope.all', SELF] },
    { name: 'HR viewer', permissions: [...EMP, D.READ, 'taskflow.hr.scope.all', SELF] },
  ]);
  // hana and hal handle HR; vic only sees warnings; mia manages pat; sue is pat's peer.
  const people: Array<[string, unknown]> = [
    ['hana', hr._id],
    ['hal', hr._id],
    ['vic', viewer._id],
    ['mia', staff._id],
    ['pat', staff._id],
    ['sue', staff._id],
  ];
  for (const [name, roleId] of people) {
    const u = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false, role: 'user', roleId });
    id[name] = String(u._id);
    await OrganizationMember.create({ organization: org, user: u._id, role: 'org_member', status: 'active' });
    token[name] = (await createToken(id[name], String(org), { name: 't' })).token;
    id[`${name}Emp`] = String((await HrmsEmployee.create({ taskflowOrganizationId: org, userId: u._id, employeeCode: name, name, joinedDate: new Date('2025-01-06') }))._id);
  }
  await HrmsEmployee.updateMany({ _id: { $in: [id.patEmp, id.sueEmp] } }, { $set: { managerId: id.miaEmp } });
  await HrmsEmployee.updateOne({ _id: id.sueEmp }, { $unset: { managerId: 1 } });
});

afterAll(async () => {
  await flushAuditLogs();
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('warnings (AUT-65)', () => {
  it('HR or the manager records one; the employee and HR see it, peers and other managers never do', async () => {
    // A peer, someone recording for themselves and a read-only HR viewer cannot.
    expect((await send('sue', '/hrms/cases/warnings', { employeeId: id.patEmp, level: 'Verbal warning', incident: 'x' }, false)).status).toBe(403);
    expect((await send('pat', '/hrms/cases/warnings', { employeeId: id.patEmp, level: 'Verbal warning', incident: 'x' }, false)).body.message).toMatch(/yourself/);
    expect((await send('vic', '/hrms/cases/warnings', { employeeId: id.patEmp, level: 'Verbal warning', incident: 'x' }, false)).status).toBe(403);
    expect((await send('mia', '/hrms/cases/warnings', { employeeId: id.patEmp, level: 'Banished', incident: 'x' }, false)).body.message).toMatch(/Pick a warning level/);

    // The manager records a verbal warning; HR a written one with a signed letter.
    const verbal = await send('mia', '/hrms/cases/warnings', { employeeId: id.patEmp, level: 'verbal warning', incident: 'Late to three client calls', incidentDate: '2026-11-02' }, false);
    expect(verbal.status).toBe(201);
    expect(verbal.body.data).toMatchObject({ level: 'Verbal warning', status: 'issued' });
    expect(told()).toEqual([id.pat]);
    const written = await send('hana', '/hrms/cases/warnings', { employeeId: id.patEmp, level: 'Written warning', incident: 'Missed the deadline again', letter: 'Dear Pat…' });
    expect(written.body.data.letterFile).toMatchObject({ originalName: 'letter.pdf' });

    // HR (even read-only) and the manager see both; a peer and an unrelated manager see none.
    expect((await call('vic', 'GET', '/hrms/cases/warnings')).body.data.rows).toHaveLength(2);
    expect((await call('mia', 'GET', '/hrms/cases/warnings')).body.data.rows).toHaveLength(2);
    expect((await call('sue', 'GET', '/hrms/cases/warnings')).body.data.rows).toHaveLength(0);
    expect((await call('sue', 'GET', `/hrms/cases/warnings/${written.body.data._id}/letter`)).status).toBe(404);
    expect((await mine('sue')).warnings).toHaveLength(0);
    expect((await mine('mia')).team.warnings).toHaveLength(2);
    // A person never sees their own warnings in the HR list, only on Me.
    expect((await call('hana', 'GET', '/hrms/cases/warnings')).body.data.rows).toHaveLength(2);

    // Pat reads the letter and acknowledges with their side; whoever issued it is told.
    const res = await fetch(`${base}/api/me/hr/cases/warnings/${written.body.data._id}/letter`, { headers: { Authorization: `Bearer ${token.pat}` } });
    expect(Buffer.from(await res.arrayBuffer()).equals(PDF)).toBe(true);
    notified.mockClear();
    const ack = await call('pat', 'POST', `/me/hr/cases/warnings/${written.body.data._id}/acknowledge`, { comment: 'The deadline moved twice' });
    expect(ack.body.data).toMatchObject({ status: 'acknowledged', employeeComment: 'The deadline moved twice' });
    expect(told()).toEqual([id.hana]);
    expect((await call('pat', 'POST', `/me/hr/cases/warnings/${written.body.data._id}/acknowledge`, {})).status).toBe(409);
    expect((await call('sue', 'POST', `/me/hr/cases/warnings/${verbal.body.data._id}/acknowledge`, {})).status).toBe(404);

    // Withdrawing needs a reason, keeps the record and tells Pat.
    expect((await call('mia', 'POST', `/hrms/cases/warnings/${verbal.body.data._id}/withdraw`, {})).body.message).toMatch(/why/);
    notified.mockClear();
    expect((await call('mia', 'POST', `/hrms/cases/warnings/${verbal.body.data._id}/withdraw`, { reason: 'Calls were rescheduled by the client' })).body.data.status).toBe('withdrawn');
    expect(told()).toEqual([id.pat]);
    expect((await mine('pat')).warnings.map((w: { status: string }) => w.status).sort()).toEqual(['acknowledged', 'withdrawn']);

    // Every view and change is audited.
    expect(await audits('hr.warning.issue')).toBe(2);
    expect(await audits('hr.warning.acknowledge')).toBe(1);
    expect(await audits('hr.warning.withdraw')).toBe(1);
    expect(await audits('hr.warning.view_letter')).toBe(1);
    expect(await audits('hr.warning.list')).toBeGreaterThanOrEqual(4);
  });
});

describe('grievances (AUT-65)', () => {
  it('raised from Me, handled by HR, never seen by the people it is about; confidential ones hide from the manager', async () => {
    expect((await call('pat', 'POST', '/me/hr/cases/grievances', { subject: 'x' })).status).toBe(400);
    expect((await call('pat', 'POST', '/me/hr/cases/grievances', { subject: 'x', details: 'y', aboutEmployeeIds: [id.patEmp] })).body.message).toMatch(/yourself/);
    const open = await call('pat', 'POST', '/me/hr/cases/grievances', { subject: 'Desk too far from team', details: 'I was moved to another floor', category: 'Working conditions' });
    expect(open.status).toBe(201);
    expect(told()).toEqual([id.hal, id.hana].sort());
    notified.mockClear();
    // About Hal, who also handles grievances: Hal is not told and never sees it.
    const about = await call('pat', 'POST', '/me/hr/cases/grievances', { subject: 'Comments in review', details: 'Hal said…', category: 'Workplace conduct', confidential: true, aboutEmployeeIds: [id.halEmp] });
    expect(told()).toEqual([id.hana]);

    expect((await call('hana', 'GET', '/hrms/cases/grievances')).body.data.rows).toHaveLength(2);
    expect((await call('hal', 'GET', '/hrms/cases/grievances')).body.data.rows.map((g: { subject: string }) => g.subject)).toEqual(['Desk too far from team']);
    expect((await call('hal', 'GET', `/hrms/cases/grievances/${about.body.data._id}`)).status).toBe(404);
    expect((await call('sue', 'GET', `/hrms/cases/grievances/${open.body.data._id}`)).status).toBe(404);
    expect((await call('vic', 'GET', '/hrms/cases/grievances')).body.data.rows).toHaveLength(0);

    // The manager sees that the open one exists and where it stands, not what it says; the confidential one not at all.
    const team = (await mine('mia')).team.grievances;
    expect(team).toHaveLength(1);
    expect(team[0]).toMatchObject({ subject: 'Desk too far from team', notes: [] });
    expect(team[0]).not.toHaveProperty('details');

    // Hana assigns Vic to investigate; Hal (the subject) cannot be the investigator.
    expect((await call('hana', 'PATCH', `/hrms/cases/grievances/${about.body.data._id}`, { investigatorUserId: id.hal })).body.message).toMatch(/investigator cannot/);
    notified.mockClear();
    const assigned = await call('hana', 'PATCH', `/hrms/cases/grievances/${about.body.data._id}`, { investigatorUserId: id.vic });
    expect(assigned.body.data).toMatchObject({ status: 'investigating', investigator: { name: 'vic' } });
    expect(told()).toEqual([id.vic]);
    expect((await mine('vic')).investigating).toHaveLength(1);
    expect((await call('vic', 'GET', '/hrms/cases/grievances')).body.data.rows).toHaveLength(1);

    // The investigator keeps an internal note and a shared one; Pat sees only the shared one.
    expect((await call('vic', 'PATCH', `/hrms/cases/grievances/${about.body.data._id}`, { investigatorUserId: id.sue })).status).toBe(403);
    await call('vic', 'PATCH', `/hrms/cases/grievances/${about.body.data._id}`, { note: 'Spoke to two witnesses', internal: true });
    notified.mockClear();
    await call('vic', 'PATCH', `/hrms/cases/grievances/${about.body.data._id}`, { note: 'We are speaking to the people involved', internal: false });
    expect(told()).toEqual([id.pat]);
    const patView = (await mine('pat')).grievances.find((g: { _id: string }) => g._id === about.body.data._id);
    expect(patView.notes.map((n: { text: string }) => n.text)).toEqual(['We are speaking to the people involved']);

    // Resolving needs the outcome; Pat is told it.
    expect((await call('vic', 'PATCH', `/hrms/cases/grievances/${about.body.data._id}`, { status: 'resolved' })).body.message).toMatch(/outcome/);
    notified.mockClear();
    const resolved = await call('vic', 'PATCH', `/hrms/cases/grievances/${about.body.data._id}`, { status: 'resolved', outcome: 'Hal had coaching; review comments were corrected' });
    expect(resolved.body.data).toMatchObject({ status: 'resolved', outcome: 'Hal had coaching; review comments were corrected' });
    expect(notified.mock.calls[0][0]).toMatchObject({ userId: id.pat, body: expect.stringMatching(/resolved.*Outcome: Hal had coaching/) });

    // Pat withdraws the open one; a settled one cannot be withdrawn.
    expect((await call('pat', 'POST', `/me/hr/cases/grievances/${open.body.data._id}/withdraw`, {})).body.data.status).toBe('withdrawn');
    expect((await call('pat', 'POST', `/me/hr/cases/grievances/${about.body.data._id}/withdraw`, {})).status).toBe(409);

    expect(await audits('hr.grievance.raise')).toBe(2);
    expect(await audits('hr.grievance.update')).toBe(4);
    expect(await audits('hr.grievance.view')).toBe(0); // Hal's refused look is not a view
    await call('hana', 'GET', `/hrms/cases/grievances/${about.body.data._id}`);
    expect(await audits('hr.grievance.view')).toBe(1);
  });
});

describe('records and rights (AUT-65)', () => {
  it('follow archiving, never block deleting a record added by mistake, and are granted by the migration', async () => {
    const extra = await HrmsEmployee.create({ taskflowOrganizationId: org, employeeCode: 'oops', name: 'Oops', joinedDate: new Date('2026-11-01') });
    await send('hana', '/hrms/cases/warnings', { employeeId: String(extra._id), level: 'Verbal warning', incident: 'Test' }, false);
    await call('pat', 'POST', '/me/hr/cases/grievances', { subject: 'x', details: 'y', aboutEmployeeIds: [String(extra._id)] });
    expect(await deleteEmployee(String(extra._id), String(org), null, id.hana)).toEqual({ deleted: true, archived: false });
    expect(await HrmsWarning.countDocuments({ employeeId: extra._id })).toBe(0);
    expect((await HrmsGrievance.findOne({ subject: 'x' }).lean())!.aboutEmployeeIds).toEqual([]);
    expect(await audits('hr.case.removed_with_record')).toBe(1);

    expect(caseRightsToAdd(['taskflow.hr.employee.update']).sort()).toEqual([D.MANAGE, D.READ, GRIEVE].sort());
    expect(caseRightsToAdd(['taskflow.hr.employee.read'])).toEqual([D.READ]);
    expect(caseRightsToAdd(['taskflow.hr.*', 'taskflow.hr.employee.update'])).toEqual([]);
    expect(caseRightsToAdd(['taskflow.self.profile.read'])).toEqual([]);
  });
});
