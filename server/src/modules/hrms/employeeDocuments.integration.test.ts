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
import { AuditLog } from '../auditLogs/auditLog.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { forgetAccessRules } from '../auth/accessProfile';
import { Role } from '../roles/role.model';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { ReminderLog } from '../reminders/reminderLog.model';
import { DocumentRecord } from '../documents/models/documentRecord.model';
import { PolicyAcceptance } from '../documents/policyAcceptance';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsEmployeeDocument } from './models/hrmsEmployeeDocument.model';
import { HrmsCandidate } from './models/hrmsPeople.model';
import { HrmsOffer } from './models/hrmsOffer.model';
import { remindDocumentExpiry } from './employeeDocuments.service';
import { expiryState } from './employeeDocuments';
import { documentRightsToAdd } from '../../migrations/migrateDataScopes';
import { deleteEmployee } from './hrms.service';

// Files live in memory here, not in the uploads folder.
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

const DOC = { READ: 'taskflow.hr.document.read', MANAGE: 'taskflow.hr.document.manage', SENSITIVE: 'taskflow.hr.document.sensitive' };
const EMP = ['taskflow.hr.employee.list', 'taskflow.hr.employee.read', 'taskflow.hr.employee.update'];
const notified = notifyUser as jest.Mock;
let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let org: mongoose.Types.ObjectId;
const id: Record<string, string> = {};
const token: Record<string, string> = {};
const PDF = Buffer.from('%PDF-1.4\n%test document\n');

async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token[who]}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}
async function send(who: string, method: string, path: string, fields: Record<string, string>, file: { bytes: Buffer; name: string; type: string } | null = { bytes: PDF, name: 'scan.pdf', type: 'application/pdf' }) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  if (file) form.append('file', new Blob([new Uint8Array(file.bytes)], { type: file.type }), file.name);
  const res = await fetch(`${base}/api${path}`, { method, headers: { Authorization: `Bearer ${token[who]}` }, body: form });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}
const download = async (who: string, path: string) => {
  const res = await fetch(`${base}/api${path}`, { headers: { Authorization: `Bearer ${token[who]}` } });
  return { status: res.status, text: await res.text(), disposition: res.headers.get('content-disposition') };
};
const day = (offset: number) => {
  const d = new Date(Date.now() + offset * 86_400_000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const recipients = () => notified.mock.calls.map(([p]) => String(p.userId)).sort();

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
  org = (await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() }))._id as mongoose.Types.ObjectId;
  const [staff, hr, hrSensitive, teamLead] = await Role.create([
    { name: 'Staff', permissions: ['taskflow.self.profile.read'] },
    { name: 'HR', permissions: [...EMP, DOC.READ, DOC.MANAGE, 'taskflow.hr.scope.all'] },
    { name: 'HR lead', permissions: [...EMP, DOC.READ, DOC.MANAGE, DOC.SENSITIVE, 'taskflow.hr.salary.read', 'taskflow.hr.scope.all', 'taskflow.self.profile.read'] },
    { name: 'Team lead', permissions: [...EMP, DOC.READ, 'taskflow.hr.scope.team'] },
  ]);
  const people: Array<[string, unknown]> = [
    ['hana', hr._id],
    ['sam', hrSensitive._id],
    ['tina', teamLead._id],
    ['pat', staff._id],
  ];
  for (const [name, roleId] of people) {
    const u = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false, role: 'user', roleId });
    id[name] = String(u._id);
    await OrganizationMember.create({ organization: org, user: u._id, role: 'org_member', status: 'active' });
    token[name] = (await createToken(id[name], String(org), { name: 't' })).token;
    id[`${name}Emp`] = String((await HrmsEmployee.create({ taskflowOrganizationId: org, userId: u._id, employeeCode: name, name, joinedDate: new Date('2026-01-05') }))._id);
  }
});

afterAll(async () => {
  await flushAuditLogs();
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('employee documents (AUT-63)', () => {
  it('HR uploads one with type, number and expiry; the file is served only through HR, never by its key', async () => {
    const added = await send('hana', 'POST', `/hrms/employees/${id.patEmp}/documents`, { type: 'Certificate', title: 'AWS', number: 'C-123', issuedOn: '2026-01-10', expiresOn: day(200) });
    expect(added.status).toBe(201);
    expect(added.body.data).toMatchObject({ type: 'Certificate', number: 'C-123', status: 'verified', expiry: 'valid', file: { originalName: 'scan.pdf' } });
    expect(JSON.stringify(added.body.data)).not.toMatch(/key|\/uploads\//);

    const listed = await call('hana', 'GET', `/hrms/employees/${id.patEmp}/documents`);
    expect(listed.body.data.documents).toHaveLength(1);
    const file = await download('hana', `/hrms/documents/${added.body.data._id}/file`);
    expect(file.status).toBe(200);
    expect(file.text).toContain('%test document');
    // The employee has no HR rights: their own copy comes from Me, not from HR's route.
    expect((await download('pat', `/hrms/documents/${added.body.data._id}/file`)).status).toBe(403);
    expect((await download('pat', `/me/hr/documents/${added.body.data._id}/file`)).text).toContain('%test document');

    // Bad input is refused.
    expect((await send('hana', 'POST', `/hrms/employees/${id.patEmp}/documents`, { type: 'Lottery ticket' })).status).toBe(400);
    expect((await send('hana', 'POST', `/hrms/employees/${id.patEmp}/documents`, { type: 'Other' }, null)).body.message).toMatch(/Attach/);
    expect((await send('hana', 'POST', `/hrms/employees/${id.patEmp}/documents`, { type: 'Other', issuedOn: day(5), expiresOn: day(1) })).status).toBe(400);
    expect((await send('hana', 'POST', `/hrms/employees/${id.patEmp}/documents`, { type: 'Other' }, { bytes: Buffer.from('MZ'), name: 'run.exe', type: 'application/octet-stream' })).status).toBe(400);
    expect((await send('tina', 'POST', `/hrms/employees/${id.patEmp}/documents`, { type: 'Other' })).status).toBe(403);
  });

  it('keeps sensitive types to those allowed, and everything inside HR reach', async () => {
    expect((await send('hana', 'POST', `/hrms/employees/${id.patEmp}/documents`, { type: 'Passport', number: 'P1' })).status).toBe(403);
    const passport = await send('sam', 'POST', `/hrms/employees/${id.patEmp}/documents`, { type: 'passport', number: 'P1', expiresOn: day(400) });
    expect(passport.status).toBe(201);
    expect(passport.body.data).toMatchObject({ type: 'Passport', sensitive: true });

    const forHana = await call('hana', 'GET', `/hrms/employees/${id.patEmp}/documents`);
    expect(forHana.body.data).toMatchObject({ documents: [], hiddenSensitive: 1 });
    expect(forHana.body.data.types).not.toContain('Passport');
    expect((await download('hana', `/hrms/documents/${passport.body.data._id}/file`)).status).toBe(404);
    expect((await call('hana', 'DELETE', `/hrms/documents/${passport.body.data._id}`)).status).toBe(404);

    // Opening a sensitive file is audited.
    await download('sam', `/hrms/documents/${passport.body.data._id}/file`);
    await flushAuditLogs();
    expect(await AuditLog.countDocuments({ action: 'hr.document.view' })).toBe(1);

    // Tina reaches only her own team (nobody reports to her).
    expect((await call('tina', 'GET', `/hrms/employees/${id.patEmp}/documents`)).status).toBe(404);
    expect((await call('tina', 'GET', '/hrms/documents?view=all')).body.data.rows).toEqual([]);
    expect((await call('sam', 'GET', '/hrms/documents?view=all')).body.data.rows).toHaveLength(1);
  });

  it('is requested from the employee, sent in from Me, and verified or sent back', async () => {
    const asked = await call('hana', 'POST', `/hrms/employees/${id.patEmp}/documents/request`, { type: 'Signed contract', note: 'Signed copy of your contract', dueOn: day(7) });
    expect(asked.status).toBe(201);
    expect(recipients()).toEqual([id.pat]);
    expect((await call('hana', 'POST', `/hrms/employees/${id.patEmp}/documents/request`, { type: 'Signed contract' })).status).toBe(409);
    notified.mockClear();

    const mine = await call('pat', 'GET', '/me/hr/documents');
    expect(mine.body.data.documents).toMatchObject([{ type: 'Signed contract', status: 'requested', note: 'Signed copy of your contract' }]);
    const docId = asked.body.data._id;
    const sent = await send('pat', 'POST', `/me/hr/documents/${docId}/submit`, { number: 'K-9' });
    expect(sent.body.data).toMatchObject({ status: 'submitted', number: 'K-9' });
    expect(recipients()).toEqual([id.hana]);
    expect((await call('hana', 'GET', '/hrms/documents')).body.data.counts).toMatchObject({ toVerify: 1 });
    // Not someone else's, and not twice.
    expect((await send('sam', 'POST', `/me/hr/documents/${docId}/submit`, {})).status).toBe(404);
    expect((await send('pat', 'POST', `/me/hr/documents/${docId}/submit`, {})).status).toBe(409);

    notified.mockClear();
    expect((await call('hana', 'POST', `/hrms/documents/${docId}/review`, { decision: 'reject' })).status).toBe(400);
    const back = await call('hana', 'POST', `/hrms/documents/${docId}/review`, { decision: 'reject', reason: 'Page 2 is missing' });
    expect(back.body.data).toMatchObject({ status: 'requested', rejectedReason: 'Page 2 is missing', file: null });
    expect(notified.mock.calls[0][0]).toMatchObject({ userId: id.pat, body: 'Page 2 is missing' });

    await send('pat', 'POST', `/me/hr/documents/${docId}/submit`, {});
    const ok = await call('hana', 'POST', `/hrms/documents/${docId}/review`, { decision: 'verify' });
    expect(ok.body.data).toMatchObject({ status: 'verified', verifiedBy: id.hana });

    // Someone without an account cannot be asked.
    const ghost = await HrmsEmployee.create({ taskflowOrganizationId: org, employeeCode: 'g', name: 'Ghost', joinedDate: new Date('2026-01-05') });
    expect((await call('hana', 'POST', `/hrms/employees/${ghost._id}/documents/request`, { type: 'Other' })).status).toBe(409);
  });

  it('reminds the employee and HR before a document expires, once, and leaves replaced ones alone', async () => {
    const soon = (await send('sam', 'POST', `/hrms/employees/${id.patEmp}/documents`, { type: 'Certificate', expiresOn: day(10) })).body.data;
    const visa = (await send('sam', 'POST', `/hrms/employees/${id.hanaEmp}/documents`, { type: 'Visa', expiresOn: day(5) })).body.data;
    await send('sam', 'POST', `/hrms/employees/${id.patEmp}/documents`, { type: 'Certificate', expiresOn: day(300) }); // later one, not due
    notified.mockClear();

    // The pat certificate is replaced by a later one of the same type: no reminder for it.
    expect(await remindDocumentExpiry()).toBe(1);
    // Visa is sensitive: Hana is its owner; HR without the sensitive right (Hana as HR) is not told, Sam is.
    expect(recipients()).toEqual([id.hana, id.sam].sort());
    expect(notified.mock.calls.find(([p]) => p.userId === id.hana)![0].title).toMatch(/^Your Visa expires in 5 days/);
    expect(await remindDocumentExpiry()).toBe(0);

    await HrmsEmployeeDocument.deleteMany({ _id: { $ne: soon._id } });
    notified.mockClear();
    expect(await remindDocumentExpiry()).toBe(1);
    expect(recipients()).toEqual([id.hana, id.pat, id.sam].sort());
    void visa;
  });

  it('lists the accepted offer letter (with pay rights) and policy acceptances beside the documents', async () => {
    const cand = await HrmsCandidate.collection.insertOne({ taskflowOrganizationId: org, name: 'Pat', hiredEmployeeId: new mongoose.Types.ObjectId(id.patEmp) });
    await HrmsOffer.collection.insertOne({
      taskflowOrganizationId: org,
      candidateId: cand.insertedId,
      status: 'accepted',
      annualCtc: 90_000,
      currency: 'USD',
      letter: 'Dear Pat, we offer you the role.',
      response: { decision: 'accepted', name: 'Pat', at: new Date('2025-12-20') },
      updatedAt: new Date(),
    });
    const policy = await DocumentRecord.create({ taskflowOrganizationId: org, title: 'Code of conduct', kind: 'policy', status: 'approved' });
    await PolicyAcceptance.create({ taskflowOrganizationId: org, documentId: policy._id, version: 2, employeeId: id.patEmp, userId: id.pat, acceptedAt: new Date() });

    const mine = (await call('pat', 'GET', '/me/hr/documents')).body.data;
    expect(mine.offerLetter).toMatchObject({ letter: 'Dear Pat, we offer you the role.', acceptedName: 'Pat' });
    expect(mine.policies).toMatchObject([{ title: 'Code of conduct', version: 2 }]);
    expect((await call('sam', 'GET', `/hrms/employees/${id.patEmp}/documents`)).body.data.offerLetter).toMatchObject({ annualCtc: 90_000 });
    // Hana may not see pay, so not the letter either; policies are fine.
    const hana = (await call('hana', 'GET', `/hrms/employees/${id.patEmp}/documents`)).body.data;
    expect(hana.offerLetter).toBeNull();
    expect(hana.policies).toHaveLength(1);
  });

  it('counts documents as history, so the person is archived, not deleted', async () => {
    await send('hana', 'POST', `/hrms/employees/${id.patEmp}/documents`, { type: 'Other' });
    await HrmsEmployee.updateOne({ _id: id.patEmp }, { $set: { status: 'terminated', exitDate: new Date('2026-06-01') } });
    await deleteEmployee(id.patEmp, String(org), null, id.hana);
    expect(await HrmsEmployee.findById(id.patEmp).lean()).toMatchObject({ archivedAt: expect.any(Date) });
  });
});

describe('document rules', () => {
  it('works out expiry state from the reminder window', () => {
    const today = new Date('2026-12-04T00:00:00Z');
    expect(expiryState(null, today, 30)).toBe('none');
    expect(expiryState(new Date('2027-02-01T00:00:00Z'), today, 30)).toBe('valid');
    expect(expiryState(new Date('2026-12-20T00:00:00Z'), today, 30)).toBe('expiring');
    expect(expiryState(new Date('2026-12-04T00:00:00Z'), today, 30)).toBe('expiring');
    expect(expiryState(new Date('2026-12-03T00:00:00Z'), today, 30)).toBe('expired');
  });

  it('gives document rights to roles that already handle employee records, never the sensitive one', () => {
    expect(documentRightsToAdd(['taskflow.hr.employee.update'])).toEqual([DOC.READ, DOC.MANAGE]);
    expect(documentRightsToAdd(['taskflow.hr.employee.read'])).toEqual([DOC.READ]);
    expect(documentRightsToAdd(['taskflow.hr.*'])).toEqual([]);
    expect(documentRightsToAdd(['taskflow.self.profile.read'])).toEqual([]);
  });
});
