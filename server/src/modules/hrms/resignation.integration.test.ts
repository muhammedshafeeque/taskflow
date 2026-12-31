/**
 * AUT-181: Jo resigns from Me, Dev (their manager) accepts, Hana in HR sets the last day with a 15-day shortfall to
 * recover, the offboarding starts, the exit interview is collected, and attrition by reason shows for HR.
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
import { HrmsChecklist, HrmsChecklistTemplate } from './models/hrmsPeople.model';
import { HrmsResignation } from './models/hrmsResignation.model';
import { HrmsPayrollAdjustment } from './models/hrmsPayrollAdjustment.model';
import { generatePayrollRun } from './payroll.service';
import { localToday } from './attendanceDay';
import { shortfallDays } from './resignation.service';
import { ApprovalPolicy, ApprovalRequest } from '../approvals/approval.models';
import { decideForRecord } from '../approvals/approvals.service';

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
const DAY = 86_400_000;
const inDays = (n: number) => new Date(localToday().getTime() + n * DAY).toISOString().slice(0, 10);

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
  org = (await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() }))._id as mongoose.Types.ObjectId;
  const hr = await Role.create({ name: 'HR', permissions: ['taskflow.hr.employee.update', 'taskflow.hr.employee.read', 'taskflow.hr.dashboard.read', 'taskflow.hr.scope.all', 'taskflow.self.profile.read'] });
  const staff = await Role.create({ name: 'Staff', permissions: ['taskflow.self.profile.read'] });
  for (const name of ['hana', 'dev', 'jo', 'kim']) {
    const user = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false, roleId: name === 'hana' ? hr._id : staff._id });
    uid[name] = String(user._id);
    await OrganizationMember.create({ organization: org, user: user._id, role: 'org_member', status: 'active' });
    token[name] = (await createToken(String(user._id), String(org), { name: 't' })).token;
    emp[name] = String(
      (
        await HrmsEmployee.create({
          taskflowOrganizationId: org,
          userId: user._id,
          employeeCode: name,
          name,
          joinedDate: new Date('2025-01-01'),
          status: 'active',
          annualCtc: 120000,
          currency: 'USD',
          noticePeriodDays: name === 'jo' ? 30 : null,
          ...(name === 'jo' || name === 'kim' ? { managerId: emp.dev } : {}),
        })
      )._id
    );
  }
  await HrmsChecklistTemplate.create({ taskflowOrganizationId: org, name: 'Offboarding', kind: 'offboarding', tasks: [{ title: 'Collect laptop', assignTo: 'hr', dueOffsetDays: 0 }] });
});
afterAll(async () => {
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('resignation (AUT-181)', () => {
  it('counts unserved notice in calendar days', () => {
    expect(shortfallDays({ submittedAt: new Date('2026-12-01T10:00:00Z'), noticePeriodDays: 30 }, new Date('2026-12-16T00:00:00Z'))).toBe(15);
    expect(shortfallDays({ submittedAt: new Date('2026-12-01T10:00:00Z'), noticePeriodDays: 30 }, new Date('2027-01-05T00:00:00Z'))).toBe(0);
  });

  it('goes from Me to manager to HR, starts offboarding, recovers the shortfall and collects the exit interview', async () => {
    const mine = await call('jo', 'GET', '/me/hr/resignation');
    expect(mine.body.data).toMatchObject({ resignation: null, noticePeriodDays: 30, defaultLastDay: inDays(30) });
    expect(mine.body.data.reasons).toContain('Better opportunity');

    expect((await call('jo', 'POST', '/me/hr/resignation', { reason: 'Bored', requestedLastDay: inDays(15) })).status).toBe(400);
    const sent = await call('jo', 'POST', '/me/hr/resignation', { reason: 'Better opportunity', comments: 'Thanks for everything', requestedLastDay: inDays(15) });
    expect(sent.status).toBe(200);
    expect(sent.body.data).toMatchObject({ status: 'submitted', noticePeriodDays: 30 });
    expect((await call('jo', 'POST', '/me/hr/resignation', { reason: 'Other' })).status).toBe(409);

    // Only their manager can respond.
    expect((await call('hana', 'POST', `/me/hr/team/resignations/${sent.body.data._id}/respond`, { decision: 'accept' })).status).toBe(404);
    expect((await call('dev', 'GET', '/me/hr/team/resignations')).body.data).toHaveLength(1);
    expect((await call('dev', 'POST', `/me/hr/team/resignations/${sent.body.data._id}/respond`, { decision: 'accept', note: 'Sad to see you go' })).body.data.manager.decision).toBe('accept');

    const accept = (body: Record<string, unknown>) => call('hana', 'POST', `/hrms/resignations/${sent.body.data._id}/accept`, body);
    const short = await accept({ lastWorkingDay: inDays(15) });
    expect(short.status).toBe(400);
    expect(short.body.data).toEqual({ code: 'NOTICE_SHORTFALL', shortfallDays: 15 });
    const ok = await accept({ lastWorkingDay: inDays(15), shortfallAction: 'recover' });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ status: 'accepted', hr: { shortfallDays: 15, shortfallAction: 'recover', shortfallAmount: 5000 } });
    expect((await accept({ lastWorkingDay: inDays(15), shortfallAction: 'waive' })).status).toBe(409);

    // Exit date set, offboarding started, and the shortfall waits for the final run.
    const jo = await HrmsEmployee.findById(emp.jo).lean();
    expect(jo!.exitDate!.toISOString().slice(0, 10)).toBe(inDays(15));
    expect(jo!.exitReason).toBe('Resigned: Better opportunity');
    expect(await HrmsChecklist.countDocuments({ employeeId: emp.jo, kind: 'offboarding' })).toBe(1);
    const [adj] = await HrmsPayrollAdjustment.find({ employeeId: emp.jo }).lean();
    expect(adj).toMatchObject({ source: 'notice', kind: 'recovery', amount: 5000, period: inDays(15).slice(0, 7) });
    const run = await generatePayrollRun(String(org), inDays(15).slice(0, 7), uid.hana);
    const slip = run!.payslips.find((p) => String(p.employeeId) === emp.jo)!;
    expect(slip.deductions).toContainEqual({ name: 'Notice shortfall: 15 days', amount: 5000 });

    // Accepted: no withdrawing from Me.
    expect((await call('jo', 'POST', '/me/hr/resignation/withdraw')).status).toBe(409);

    // The exit interview opens 5 days before the last day.
    expect((await call('jo', 'POST', '/me/hr/resignation/exit-interview', { answers: [] })).status).toBe(409);
    await HrmsResignation.updateOne({ _id: sent.body.data._id }, { $set: { 'exitInterview.opensOn': localToday() } });
    const questions: string[] = (await call('jo', 'GET', '/me/hr/resignation')).body.data.exitInterviewQuestions;
    expect(questions.length).toBeGreaterThan(0);
    const sentInterview = await call('jo', 'POST', '/me/hr/resignation/exit-interview', { answers: [{ question: questions[0], answer: 'A better role elsewhere' }] });
    expect(sentInterview.status).toBe(200);
    expect((await call('jo', 'POST', '/me/hr/resignation/exit-interview', { answers: [{ question: questions[0], answer: 'again' }] })).status).toBe(409);
    // Jo sees that it was sent; only HR sees what was said.
    expect((await call('jo', 'GET', '/me/hr/resignation')).body.data.resignation.exitInterview.answers).toBeUndefined();
    const hrView = await call('hana', 'GET', `/hrms/resignations/${sent.body.data._id}`);
    expect(hrView.body.data.exitInterview.answers[0]).toEqual({ question: questions[0], answer: 'A better role elsewhere' });
    expect((await call('dev', 'GET', `/hrms/resignations/${sent.body.data._id}`)).status).toBe(403);

    expect((await call('hana', 'GET', '/hrms/resignations/attrition')).body.data).toEqual([{ reason: 'Better opportunity', count: 1 }]);
  });

  it('can be withdrawn before HR accepts, and a retained person stays', async () => {
    const kim = await call('kim', 'POST', '/me/hr/resignation', { reason: 'Compensation' });
    expect(kim.body.data.noticePeriodDays).toBe(30); // the workspace default
    expect((await call('kim', 'POST', '/me/hr/resignation/withdraw')).body.data.status).toBe('withdrawn');
    const again = await call('kim', 'POST', '/me/hr/resignation', { reason: 'Compensation' });
    const retained = await call('dev', 'POST', `/me/hr/team/resignations/${again.body.data._id}/respond`, { decision: 'retain', note: 'Raise agreed' });
    expect(retained.body.data.status).toBe('retained');
    expect((await call('hana', 'POST', `/hrms/resignations/${again.body.data._id}/accept`, {})).status).toBe(409);
    expect((await HrmsEmployee.findById(emp.kim).lean())!.exitDate).toBeUndefined();
  });
  // AUT-325: notice by level, and a resignation chain that approves before HR accepts.
  it('takes the notice from the level when the person has none, and waits for the chain before HR accepts', async () => {
    await HrmsEmployee.updateOne({ _id: emp.kim }, { $set: { level: 'Lead' } });
    const set = await call('hana', 'PUT', '/hrms/resignations/settings', { noticeByLevel: [{ level: 'Lead', days: 90 }, { level: 'Junior', days: 30 }] });
    expect(set.status).toBe(200);
    expect(set.body.data.noticeByLevel).toEqual([{ level: 'Lead', days: 90 }, { level: 'Junior', days: 30 }]);
    expect((await call('hana', 'PUT', '/hrms/resignations/settings', { noticeByLevel: [{ level: 'Lead', days: 400 }] })).status).toBe(400);
    expect((await call('kim', 'GET', '/me/hr/resignation')).body.data.noticePeriodDays).toBe(90);
    // Jo's own 30 days win over any level.
    await HrmsEmployee.updateOne({ _id: emp.jo }, { $set: { level: 'Lead' } });
    expect((await call('jo', 'GET', '/me/hr/resignation')).body.data.noticePeriodDays).toBe(30);

    await ApprovalPolicy.create({ taskflowOrganizationId: org, recordType: 'resignation', enabled: true, steps: [{ name: 'Department head', kind: 'users', userIds: [uid.dev] }] });
    const r = await call('kim', 'POST', '/me/hr/resignation', { reason: 'Better opportunity', requestedLastDay: inDays(90) });
    expect(r.status).toBe(200);
    const id = r.body.data._id;
    expect((await HrmsResignation.findById(id).lean())!.approval?.status).toBe('pending');
    expect(await ApprovalRequest.countDocuments({ recordType: 'resignation', recordId: id, status: 'pending' })).toBe(1);
    const early = await call('hana', 'POST', `/hrms/resignations/${id}/accept`, { lastWorkingDay: inDays(90) });
    expect(early.status).toBe(409);
    expect(early.body.message).toMatch(/approval chain/);
    // Kim can't approve their own.
    await expect(decideForRecord(String(org), 'resignation', id, { userId: uid.kim, permissions: [] } as never, 'approve')).rejects.toThrow();
    await decideForRecord(String(org), 'resignation', id, { userId: uid.dev, permissions: [] } as never, 'approve');
    expect((await HrmsResignation.findById(id).lean())!.approval?.status).toBe('approved');
    const accepted = await call('hana', 'POST', `/hrms/resignations/${id}/accept`, { lastWorkingDay: inDays(90) });
    expect(accepted.status).toBe(200);

    // Sent back: HR can't accept it; withdrawing works and closes the request.
    const jo = await call('jo', 'POST', '/me/hr/resignation', { reason: 'Better opportunity' });
    await decideForRecord(String(org), 'resignation', jo.body.data._id, { userId: uid.dev, permissions: [] } as never, 'reject', 'Let us talk');
    expect((await call('hana', 'POST', `/hrms/resignations/${jo.body.data._id}/accept`, {})).status).toBe(409);
    expect((await call('jo', 'POST', '/me/hr/resignation/withdraw')).status).toBe(200);
    expect(await ApprovalRequest.countDocuments({ recordType: 'resignation', status: 'pending' })).toBe(0);
  });
});
