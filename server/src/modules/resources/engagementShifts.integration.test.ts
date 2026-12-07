/**
 * Engagement and profitability follow each person's shift (AUT-78): days off, hours per day, free-from
 * and working-day capacity. People without a shift keep the company weekend.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { User } from '../auth/user.model';
import { Project } from '../projects/project.model';
import { Issue } from '../issues/issue.model';
import { HrmsEmployee } from '../hrms/models/hrmsEmployee.model';
import { HrmsShift, HrmsShiftAssignment } from '../hrms/models/hrmsShift.model';
import { ResourceAllocation } from './models/resourceAllocation.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { getEngagement } from './engagement.service';
import { profitability } from '../insights/profitability';

jest.setTimeout(120_000);

const DAY_MS = 24 * 60 * 60 * 1000;
let mongo: MongoMemoryServer;
const ids: Record<string, string> = {};

/** The Monday at least a week ahead, so the whole test week is in the future. */
const monday = (() => {
  const now = new Date();
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) + 7 * DAY_MS);
  return new Date(d.getTime() + ((8 - d.getUTCDay()) % 7) * DAY_MS);
})();
const day = (offset: number) => new Date(monday.getTime() + offset * DAY_MS);
const key = (d: Date) => d.toISOString().slice(0, 10);
const NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());

  const [shifty, plain] = await User.create([
    { email: 'shifty@example.com', name: 'Shifty', mustChangePassword: false },
    { email: 'plain@example.com', name: 'Plain', mustChangePassword: false },
  ]);
  const org = await Organization.create({ name: 'Studio', slug: 'studio', createdBy: shifty._id });
  await OrganizationMember.create([
    { organization: org._id, user: shifty._id, role: 'org_admin', status: 'active' },
    { organization: org._id, user: plain._id, role: 'org_member', status: 'active' },
  ]);
  const [shiftyEmp] = await HrmsEmployee.create([
    { taskflowOrganizationId: org._id, employeeCode: 'E1', name: 'Shifty', userId: shifty._id, joinedDate: new Date('2025-01-01') },
    { taskflowOrganizationId: org._id, employeeCode: 'E2', name: 'Plain', userId: plain._id, joinedDate: new Date('2025-01-01') },
  ]);
  const early = await HrmsShift.create({ taskflowOrganizationId: org._id, name: 'Early', startTime: '07:00', endTime: '15:00', workingDays: [1, 2, 3] });
  await HrmsShiftAssignment.create({ taskflowOrganizationId: org._id, shiftId: early._id, employeeId: shiftyEmp._id, startDate: new Date('2025-01-01') });

  const project = await Project.create({ name: 'App', key: 'APP', lead: shifty._id, taskflowOrganizationId: org._id });
  // 20h due Friday: on a Mon–Wed shift it all has to fit Mon–Wed.
  await Issue.create({ title: 'Shifty work', key: 'APP-1', project: project._id, reporter: shifty._id, assignee: shifty._id, startDate: day(0), dueDate: day(4), timeEstimateMinutes: 1200 });
  // Fully booked Mon–Wed: free again on Thursday without a shift, but only next Monday on Mon–Wed.
  await ResourceAllocation.create([
    { taskflowOrganizationId: org._id, userId: shifty._id, projectId: project._id, percent: 100, startDate: day(0), endDate: day(2) },
    { taskflowOrganizationId: org._id, userId: plain._id, projectId: project._id, percent: 100, startDate: day(0), endDate: day(2) },
  ]);
  Object.assign(ids, { org: String(org._id), shifty: String(shifty._id), plain: String(plain._id) });
});

afterAll(async () => {
  await flushAuditLogs();
  await mongoose.disconnect();
  await mongo?.stop();
});

async function person(userId: string) {
  const report = await getEngagement(ids.org, { from: key(day(0)), to: key(day(13)), userId });
  return { report, p: report.people[0] };
}

describe('engagement follows shifts (AUT-78)', () => {
  it('uses the shift for days off and hours per day', async () => {
    const { p, report } = await person(ids.shifty);
    const week = p.days.slice(0, 7);
    expect(week.map((d) => d.kind)).toEqual(['work', 'work', 'work', 'weekend', 'weekend', 'weekend', 'weekend']);
    expect(week[3].note).toBe('Off on Early');
    // 40h a week over 3 working days.
    expect(week[0].capacityHours).toBe(13.3);
    expect(week[3].capacityHours).toBe(0);
    // The 20h task is spread over Mon–Wed only.
    expect(week.slice(0, 3).reduce((s, d) => s + d.taskHours, 0)).toBeCloseTo(20, 0);
    expect(week[3].taskHours).toBe(0);
    expect(p.summary.freeFrom).toBe(key(day(7)));
    // The team row follows who is shown: nobody works Thursday.
    expect(report.team.map((t) => t.working).slice(0, 7)).toEqual([true, true, true, false, false, false, false]);
  });

  it('keeps the company weekend for someone without a shift', async () => {
    const { p } = await person(ids.plain);
    const week = p.days.slice(0, 7);
    expect(week.map((d, i) => `${NAMES[i]}:${d.kind}`)).toEqual(['Mon:work', 'Tue:work', 'Wed:work', 'Thu:work', 'Fri:work', 'Sat:weekend', 'Sun:weekend']);
    expect(week[0].capacityHours).toBe(8);
    expect(week[5].note).toBeUndefined();
    expect(p.summary.freeFrom).toBe(key(day(3)));
  });
});

describe('profitability capacity follows shifts (AUT-78)', () => {
  it('counts each person’s own working days', async () => {
    const report = await profitability(ids.org, day(0), day(6));
    // Mon–Wed (3 days) + Mon–Fri (5 days), 8 hours a day.
    expect(report.utilisation.capacityHours).toBe(64);
  });
});
