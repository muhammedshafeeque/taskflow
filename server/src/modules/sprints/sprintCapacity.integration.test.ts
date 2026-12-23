/**
 * Sprint goal and capacity planning (AUT-123) over real HTTP: a sprint carries a goal through start and complete,
 * records whether it was met, and capacity counts working days, approved leave, holidays and project bookings
 * against the work assigned in the sprint.
 */
import http from 'http';
import type { AddressInfo } from 'net';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

process.env.PA_API_URL = 'off';
process.env.PA_DEFAULT_ORG_ID = '';

import app from '../../app';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { User } from '../auth/user.model';
import { Project } from '../projects/project.model';
import { Issue } from '../issues/issue.model';
import { Sprint } from './sprint.model';
import { HrmsEmployee } from '../hrms/models/hrmsEmployee.model';
import { HrmsLeaveRequest } from '../hrms/models/hrmsLeaveRequest.model';
import { HrmsHoliday } from '../hrms/models/hrmsPolicy.model';
import { ResourceAllocation } from '../resources/models/resourceAllocation.model';
import { ResourceProfile } from '../resources/models/resourceProfile.model';
import { ResourceSettings } from '../resources/models/resourceSettings.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { createToken } from '../apiTokens/apiToken.service';
import { createDefaultDesignations } from '../projects/projectDesignation.service';
import { ensureUserIsDefaultProjectMember } from '../projects/projectInvitations.service';

jest.setTimeout(180_000);

let mongo: MongoMemoryServer;
let server: http.Server;
let base = '';
const t: Record<string, string> = {};
const id: Record<string, string> = {};
const day = (s: string) => new Date(`${s}T00:00:00Z`);

type Json = { success?: boolean; message?: string; data?: any }; // eslint-disable-line @typescript-eslint/no-explicit-any
async function req(token: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: Json }> {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Json };
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const [ana, ben, out] = await User.create([
    { email: 'ana@example.com', name: 'Ana', mustChangePassword: false },
    { email: 'ben@example.com', name: 'Ben', mustChangePassword: false },
    { email: 'out@example.com', name: 'Out', mustChangePassword: false },
  ]);
  const org = await Organization.create({ name: 'Studio', slug: 'studio', createdBy: ana._id });
  await OrganizationMember.create([ana, ben, out].map((u) => ({ organization: org._id, user: u._id, role: 'org_member', status: 'active' })));
  const [proj, other] = await Project.create([
    { name: 'App', key: 'APP', lead: ana._id, taskflowOrganizationId: org._id },
    { name: 'Other', key: 'OTH', lead: ana._id, taskflowOrganizationId: org._id },
  ]);
  await createDefaultDesignations(String(proj._id));
  for (const u of [ana, ben]) await ensureUserIsDefaultProjectMember(String(proj._id), String(u._id));
  Object.assign(id, { org: String(org._id), app: String(proj._id), other: String(other._id), ana: String(ana._id), ben: String(ben._id) });
  t.ana = (await createToken(String(ana._id), String(org._id), { name: 'a' })).token;
  t.out = (await createToken(String(out._id), String(org._id), { name: 'o' })).token;

  // Two working weeks: Mon 4 Jan – Fri 15 Jan 2027 (10 working days).
  // Ana: 40 h/week profile, half of her time booked on this project. Ben: 30 h/week, 2 days approved leave,
  // 1 day pending leave, 50% booked on another project. A holiday on Fri 15 Jan for everyone.
  await ResourceSettings.create({ taskflowOrganizationId: org._id, hoursPerStoryPoint: 4 });
  await ResourceProfile.create([
    { taskflowOrganizationId: org._id, userId: ana._id, capacityHoursPerWeek: 40 },
    { taskflowOrganizationId: org._id, userId: ben._id, capacityHoursPerWeek: 30 },
  ]);
  await ResourceAllocation.create([
    { taskflowOrganizationId: org._id, userId: ana._id, projectId: proj._id, percent: 50, startDate: day('2026-12-01') },
    { taskflowOrganizationId: org._id, userId: ben._id, projectId: other._id, percent: 50, startDate: day('2026-12-01') },
  ]);
  const benEmp = await HrmsEmployee.create({ taskflowOrganizationId: org._id, employeeCode: 'E2', name: 'Ben', userId: ben._id, joinedDate: day('2025-01-01') });
  await HrmsLeaveRequest.create([
    { taskflowOrganizationId: org._id, employeeId: benEmp._id, type: 'annual', status: 'approved', startDate: day('2027-01-05'), endDate: day('2027-01-06'), days: 2 },
    { taskflowOrganizationId: org._id, employeeId: benEmp._id, type: 'annual', status: 'pending', startDate: day('2027-01-12'), endDate: day('2027-01-12'), days: 1 },
  ]);
  await HrmsHoliday.create({ taskflowOrganizationId: org._id, date: day('2027-01-15'), name: 'Festival' });
});

afterAll(async () => {
  if (server) await new Promise((r) => server.close(r));
  await flushAuditLogs();
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('sprint goal', () => {
  it('keeps the goal from creation through start, and records whether it was met on complete', async () => {
    const created = await req(t.ana, 'POST', '/sprints', { name: 'S1', project: id.app, goal: 'Ship sign-in', startDate: '2027-01-04', endDate: '2027-01-15' });
    expect(created.status).toBe(201);
    expect(created.body.data.goal).toBe('Ship sign-in');
    id.s1 = created.body.data._id;

    // The outcome is only known once the sprint is over.
    expect((await req(t.ana, 'PATCH', `/sprints/${id.s1}`, { goalOutcome: 'met' })).status).toBe(400);

    const started = await req(t.ana, 'POST', `/sprints/${id.s1}/start`, { goal: 'Ship sign-in and SSO' });
    expect(started.status).toBe(200);
    expect(started.body.data.goal).toBe('Ship sign-in and SSO');

    const bad = await req(t.ana, 'POST', `/sprints/${id.s1}/complete`, { goalOutcome: 'maybe' });
    expect(bad.status).toBe(400);
    const done = await req(t.ana, 'POST', `/sprints/${id.s1}/complete`, { goalOutcome: 'partly', goalNote: 'SSO slipped' });
    expect(done.status).toBe(200);
    expect(done.body.data).toMatchObject({ status: 'completed', goalOutcome: 'partly', goalNote: 'SSO slipped' });

    const changed = await req(t.ana, 'PATCH', `/sprints/${id.s1}`, { goalOutcome: 'met' });
    expect(changed.body.data.goalOutcome).toBe('met');
  });

  it('starts and completes without a body, as before', async () => {
    const s = await req(t.ana, 'POST', '/sprints', { name: 'Plain', project: id.app });
    expect((await req(t.ana, 'POST', `/sprints/${s.body.data._id}/start`)).status).toBe(200);
    const done = await req(t.ana, 'POST', `/sprints/${s.body.data._id}/complete`);
    expect(done.status).toBe(200);
    expect(done.body.data.goalOutcome ?? null).toBeNull();
  });
});

describe('sprint capacity', () => {
  beforeAll(async () => {
    const s = await req(t.ana, 'POST', '/sprints', { name: 'S2', project: id.app, startDate: '2027-01-04', endDate: '2027-01-15' });
    id.s2 = s.body.data._id;
    const base = { reporter: id.ana, project: id.app, sprint: id.s2, type: 'Story', status: 'Todo' };
    const [, parent] = await Issue.create([
      // Ana: 30 h estimated + 3 points × 4 h = 42 h, but 6 h already logged on the first is left out below.
      { ...base, title: 'Login', key: 'APP-1', assignee: id.ana, timeEstimateMinutes: 30 * 60 },
      { ...base, title: 'Epic-ish parent', key: 'APP-2', assignee: id.ana, timeEstimateMinutes: 100 * 60 },
      { ...base, title: 'Unestimated', key: 'APP-4', assignee: id.ben },
      { ...base, title: 'Nobody yet', key: 'APP-5', storyPoints: 2 },
      { ...base, title: 'Done already', key: 'APP-6', assignee: id.ben, storyPoints: 5, status: 'Done' },
    ]);
    // A sub-task in the sprint: its parent's own estimate is not counted on top.
    await Issue.create({ ...base, title: 'Child', key: 'APP-3', assignee: id.ana, storyPoints: 3, parent: parent._id });
  });

  it('counts each member’s available hours against what is assigned and warns when over', async () => {
    const res = await req(t.ana, 'GET', `/sprints/${id.s2}/capacity`);
    expect(res.status).toBe(200);
    const cap = res.body.data;
    expect(cap.sprint).toMatchObject({ startDate: '2027-01-04', endDate: '2027-01-15', datesAssumed: false });
    expect(cap.hoursPerStoryPoint).toBe(4);
    const ana = cap.members.find((m: { name: string }) => m.name === 'Ana');
    const ben = cap.members.find((m: { name: string }) => m.name === 'Ben');

    // Ana: 9 working days (holiday on the 15th) × 8 h × 50% booked here = 36 h.
    expect(ana).toMatchObject({ workingDays: 9, holidayDays: 1, shareSource: 'project_booking', sharePct: 50, availableHours: 36, availablePoints: 9 });
    expect(ana).toMatchObject({ committedIssues: 2, committedPoints: 3, committedHours: 42, overHours: true });
    // Ben: 9 − 2 days leave = 7 days × 6 h × (100 − 50% booked elsewhere) = 21 h; pending leave isn't deducted.
    expect(ben).toMatchObject({ workingDays: 7, leaveDays: 2, pendingLeaveDays: 1, shareSource: 'other_bookings', sharePct: 50, availableHours: 21 });
    expect(ben).toMatchObject({ committedIssues: 2, committedPoints: 5, committedHours: 0, unestimatedIssues: 1, overHours: false });

    expect(cap.unassigned).toEqual({ issues: 1, points: 2, hours: 8 });
    expect(cap.totals).toMatchObject({ availableHours: 57, committedHours: 50, overHours: false, availablePoints: 14.3, committedPoints: 10 });
    expect(cap.warnings).toEqual(['Ana has 42 h assigned for 36 h available.']);
  });

  it('subtracts time already logged and warns for the whole sprint', async () => {
    const login = await Issue.findOne({ key: 'APP-1' });
    await mongoose.connection.collection('worklogs').insertOne({ issue: login!._id, author: new mongoose.Types.ObjectId(id.ana), minutesSpent: 6 * 60, date: day('2027-01-04') });
    await Issue.create({ reporter: id.ana, project: id.app, sprint: id.s2, type: 'Story', status: 'Todo', title: 'Big', key: 'APP-7', assignee: id.ben, timeEstimateMinutes: 30 * 60 });
    const cap = (await req(t.ana, 'GET', `/sprints/${id.s2}/capacity`)).body.data;
    expect(cap.members.find((m: { name: string }) => m.name === 'Ana').committedHours).toBe(36);
    expect(cap.totals).toMatchObject({ committedHours: 74, overHours: true });
    expect(cap.warnings).toEqual(
      expect.arrayContaining(['The sprint has 74 h of work for 57 h of capacity.', 'Ben has 30 h assigned for 21 h available.'])
    );
  });

  it('assumes two weeks from today for a sprint without dates', async () => {
    const s = await Sprint.create({ name: 'Undated', project: id.app, board: (await Sprint.findById(id.s2))!.board });
    const cap = (await req(t.ana, 'GET', `/sprints/${s._id}/capacity`)).body.data;
    expect(cap.sprint.datesAssumed).toBe(true);
    const span = (Date.parse(cap.sprint.endDate) - Date.parse(cap.sprint.startDate)) / 86_400_000;
    expect(span).toBe(13);
  });

  it('keeps non-members out', async () => {
    expect((await req(t.out, 'GET', `/sprints/${id.s2}/capacity`)).status).toBe(403);
  });
});
