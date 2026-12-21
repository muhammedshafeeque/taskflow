/**
 * AUT-119: Dev's review of Jo opens with an evidence pack of Jo's real work in the period, and an editable draft. The
 * wording check flags biased phrases; leave, health, warnings, grievances, pay and personal details never reach the
 * AI; AI never suggests a rating; and Jo can see what Dev was shown.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../../../config/env';
import { apiRoutes } from '../../../routes';
import { errorHandler } from '../../../middleware/errorHandler';
import { callModel } from '../../../services/ai.service';
import { PROJECT_PERMISSIONS, TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';
import { createToken } from '../../apiTokens/apiToken.service';
import { flushAuditLogs } from '../../auditLogs/logAudit';
import { User } from '../../auth/user.model';
import { AiSettings } from '../../ai/layer/ai.models';
import { Issue } from '../../issues/issue.model';
import { IssueHistory } from '../../issues/issueHistory.model';
import { Organization } from '../../organizations/organization.model';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { Project } from '../../projects/project.model';
import { ProjectMember } from '../../projects/projectMember.model';
import { Role } from '../../roles/role.model';
import { ServiceTicket } from '../../service-desk/models/serviceTicket.model';
import { WorkLog } from '../../workLogs/workLog.model';
import { HrmsEmployee } from '../models/hrmsEmployee.model';
import { HrmsLeaveRequest } from '../models/hrmsLeaveRequest.model';
import { HrmsGrievance, HrmsWarning } from '../models/hrmsCases.model';
import { HrmsReview, HrmsReviewCycle } from '../models/hrmsPeople.model';
import { HrmsTraining, HrmsTrainingCompletion } from '../models/hrmsTraining.model';
import { checkWording } from './reviewWording';

jest.mock('../../../services/ai.service', () => ({ ...jest.requireActual('../../../services/ai.service'), callModel: jest.fn() }));
jest.mock('../../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

const T = TASK_FLOW_PERMISSIONS.TASKFLOW;
let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let org = '';
let reviewId = '';
const id: Record<string, string> = {};
const token: Record<string, string> = {};
let sent: Array<{ system: string; user: string }> = [];
let reply: (system: string) => unknown = () => ({});

async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token[who]}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}
const at = (s: string) => new Date(`${s}T10:00:00Z`);

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/api', apiRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  Object.assign(env, { isClaudeEnabled: true, claudeApiKey: 'k' });
  (callModel as jest.Mock).mockImplementation(async (_cfg, r: { system: string; user: string }) => {
    sent.push(r);
    return { text: JSON.stringify(reply(r.system)), model: 'm', refused: false, usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 } };
  });
});
afterAll(async () => {
  await flushAuditLogs();
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});

/** Dev reviews Jo. Hana manages appraisals. Jo is the person reviewed. */
beforeEach(async () => {
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  jest.clearAllMocks();
  sent = [];
  const by = new mongoose.Types.ObjectId();
  org = String((await Organization.create({ name: 'Co', slug: 'co', createdBy: by }))._id);
  const [member, hrRole] = await Role.create([
    { name: 'Member', permissions: [T.AI.USE] },
    { name: 'HR', permissions: [T.AI.USE, T.HR.APPRAISAL.MANAGE, T.HR.APPRAISAL.READ, T.HR.SCOPE.ALL] },
  ]);
  for (const [name, role] of Object.entries({ dev: member, jo: member, hana: hrRole, other: member })) {
    const u = await User.create({ email: `${name}@co.test`, name: name === 'jo' ? 'Jo Baker' : name, password: 'Passw0rd!x', mustChangePassword: false, roleId: role._id });
    id[name] = String(u._id);
    await OrganizationMember.create({ organization: org, user: u._id, role: 'org_member', status: 'active' });
    token[name] = (await createToken(id[name], org, { name: 't' })).token;
  }
  await AiSettings.updateOne({ taskflowOrganizationId: org }, { $set: { features: { review_helper: { enabled: true } } } }, { upsert: true });

  // Jo's HR record, with what must never be used.
  const jo = await HrmsEmployee.create({ taskflowOrganizationId: org, name: 'Jo Baker', employeeCode: 'E1', joinedDate: at('2024-01-01'), userId: id.jo, status: 'active', phone: '+91 99000 11223', annualCtc: 987654, email: 'jo@co.test' });
  id.joEmployee = String(jo._id);
  await HrmsLeaveRequest.create({ taskflowOrganizationId: org, employeeId: jo._id, type: 'sick', leaveType: 'sick', startDate: at('2026-05-04'), endDate: at('2026-05-08'), days: 5, status: 'approved', reason: 'Chemotherapy-session' } as never);
  await HrmsWarning.collection.insertOne({ taskflowOrganizationId: new mongoose.Types.ObjectId(org), employeeId: jo._id, reason: 'Warning-late-arrivals', createdAt: at('2026-06-01') });
  await HrmsGrievance.collection.insertOne({ taskflowOrganizationId: new mongoose.Types.ObjectId(org), employeeId: jo._id, subject: 'Grievance-about-team-lead', createdAt: at('2026-06-02') });

  // Work: Shop (Dev is a member) and Vault (Dev is not).
  const statuses = [{ id: 'o', name: 'Open', order: 0 }, { id: 'd', name: 'Done', order: 1, isClosed: true }];
  const shop = await Project.create({ name: 'Shop', key: 'SHOP', lead: id.dev, taskflowOrganizationId: org, statuses, environments: [{ id: 'prod', name: 'Production', order: 0 }], versions: [{ id: 'v1', name: '2.0', status: 'released', order: 0, releasedAtByEnvironment: { prod: '2026-07-01T09:00:00.000Z' } }] });
  const vault = await Project.create({ name: 'Vault', key: 'VLT', lead: id.other, taskflowOrganizationId: org, statuses });
  await ProjectMember.create({ project: shop._id, user: id.dev, permissions: [PROJECT_PERMISSIONS.ISSUE.ISSUE.READ] });
  const issue = async (p: typeof shop, key: string, title: string, extra: Record<string, unknown>, doneOn: string | null) => {
    const i = await Issue.create({ project: p._id, key, title, reporter: id.dev, assignee: id.jo, status: doneOn ? 'Done' : 'Open', type: 'Story', ...extra });
    if (doneOn) await IssueHistory.collection.insertOne({ issue: i._id, author: new mongoose.Types.ObjectId(id.jo), action: 'field_change', field: 'status', fromValue: 'Open', toValue: 'Done', createdAt: at(doneOn) });
  };
  await issue(shop, 'SHOP-1', 'Saved cards at checkout', { storyPoints: 3, dueDate: at('2026-06-30'), fixVersion: ['v1'] }, '2026-06-20');
  await issue(shop, 'SHOP-2', 'Refund rounding bug', { type: 'Bug', storyPoints: 8, dueDate: at('2026-03-01') }, '2026-03-10');
  await issue(vault, 'VLT-1', 'Secret vault migration', { storyPoints: 1 }, '2026-04-01');
  await issue(shop, 'SHOP-3', 'Done last year', {}, '2025-11-01');
  await issue(shop, 'SHOP-4', 'Still open', {}, null);
  await WorkLog.create({ issue: (await Issue.findOne({ key: 'SHOP-1' }))!._id, author: id.jo, minutesSpent: 150, date: at('2026-06-10') } as never);
  await ServiceTicket.create({ taskflowOrganizationId: org, subject: 'Refund stuck', assigneeId: id.jo, status: 'resolved', resolvedAt: at('2026-05-20'), resolutionDueAt: at('2026-05-21'), csatScore: 5, csatComment: 'Jo Baker sorted my refund quickly' });
  const [course] = await HrmsTraining.create([{ taskflowOrganizationId: org, title: 'Secure coding', audience: 'everyone' }] as never[]);
  await HrmsTrainingCompletion.create({ taskflowOrganizationId: org, trainingId: course._id, employeeId: jo._id, completedOn: at('2026-02-15') });

  // Last year's review, with a goal and a score; this year's cycle.
  const last = await HrmsReviewCycle.create({ taskflowOrganizationId: org, name: 'FY2025', periodStart: at('2025-01-01'), periodEnd: at('2025-12-31'), status: 'closed' });
  await HrmsReview.create({ taskflowOrganizationId: org, cycleId: last._id, employeeId: jo._id, employeeUserId: id.jo, reviewerId: id.dev, status: 'completed', completedAt: at('2026-01-15'), finalRating: 4, goals: [{ title: 'Own the billing module', managerScore: 4, comment: 'Shipped refunds' }] });
  const cycle = await HrmsReviewCycle.create({ taskflowOrganizationId: org, name: 'FY2026', periodStart: at('2026-01-01'), periodEnd: at('2026-12-31'), status: 'active', questions: ['What went well?'] });
  reviewId = String((await HrmsReview.create({ taskflowOrganizationId: org, cycleId: cycle._id, employeeId: jo._id, employeeUserId: id.jo, reviewerId: id.dev, status: 'pending_manager' }))._id);
});

const DRAFT = {
  strengths: [
    { text: 'Delivered saved cards at checkout before its due date, released in 2.0.', evidence: ['I2', 'R1'] },
    { text: 'Customers praise quick refund handling.', evidence: ['C1'] },
    { text: 'Strong performer, I would rate 4/5.', evidence: ['I1'] }, // a rating: dropped
    { text: 'Calm and never emotional under pressure.', evidence: ['I2'] }, // personality: dropped
    { text: 'Led the data platform rewrite.', evidence: ['I9'] }, // evidence that does not exist: dropped
  ],
  growth: [{ text: 'The refund rounding fix landed after its due date; agree earlier check-ins on larger bugs.', evidence: ['I1', 'G1'] }],
};

describe('review helper (AUT-119)', () => {
  it('opens Dev’s review of Jo with a correct evidence pack, records that Dev saw it, and shows Jo the same', async () => {
    const r = await call('dev', 'GET', `/hrms/reviews/${reviewId}/evidence`);
    expect(r.status).toBe(200);
    const pack = r.body.data.pack;
    expect(pack.work).toMatchObject({ issuesCompleted: 3, byType: { Story: 2, Bug: 1 }, bySize: { small: 1, medium: 1, large: 1, unsized: 0 }, storyPoints: 12, onTime: { withDueDate: 2, onTime: 1 }, notShown: 1, hoursLogged: 2.5 });
    expect(pack.work.issues.map((i: { key: string; onTime: boolean | null }) => [i.key, i.onTime])).toEqual([['SHOP-2', false], ['SHOP-1', true]]);
    expect(JSON.stringify(pack)).not.toContain('Secret vault'); // Dev is not in Vault
    expect(pack.work.releases).toEqual([expect.objectContaining({ project: 'Shop', version: '2.0', environment: 'Production', issues: 1 })]);
    expect(pack.support).toMatchObject({ resolved: 1, withDueTime: 1, resolvedInTime: 1, ratings: { count: 1, average: 5 } });
    expect(pack.trainings).toEqual([expect.objectContaining({ title: 'Secure coding' })]);
    expect(pack.lastGoals).toEqual([{ ref: 'G1', title: 'Own the billing module', comment: 'Shipped refunds', cycle: 'FY2025' }]);
    expect(pack.neverUsed).toEqual(expect.arrayContaining(['Leave and attendance', 'Warnings and grievances', 'Pay']));
    expect(r.body.data.aiAvailable).toBe(true);

    // Jo cannot open the reviewer's pack, but sees exactly what Dev was shown, and when.
    expect((await call('jo', 'GET', `/hrms/reviews/${reviewId}/evidence`)).status).toBe(403);
    expect((await call('other', 'GET', `/hrms/reviews/${reviewId}/evidence`)).status).toBe(403);
    const mine = await call('jo', 'GET', `/hrms/reviews/${reviewId}/evidence-shown`);
    expect(mine.body.data).toMatchObject({ shown: true, pack, openedBy: [expect.objectContaining({ name: 'dev' })], aiDrafts: 0 });
    expect((await call('dev', 'GET', `/hrms/reviews/${reviewId}/evidence-shown`)).status).toBe(404);
    // HR who manages appraisals can open it too.
    expect((await call('hana', 'GET', `/hrms/reviews/${reviewId}/evidence`)).status).toBe(200);
  });

  it('drafts from the evidence only: nothing excluded enters the prompt, every point cites evidence, and no rating', async () => {
    reply = () => DRAFT;
    const r = await call('dev', 'POST', `/hrms/reviews/${reviewId}/ai/draft`);
    expect(r.status).toBe(200);
    const prompt = sent.map((s) => `${s.system}\n${s.user}`).join('\n');
    for (const never of [/Jo\b/, /Baker/, /Chemotherapy/i, /sick/i, /Warning-late/i, /Grievance-about/i, /987654/, /99000/, /jo@co\.test/, /Secret vault/i, /managerScore|finalRating|rated 4|score: 4/i]) expect(prompt).not.toMatch(never);
    expect(prompt).toContain('C1. Customer comment (5/5): the person sorted my refund quickly');
    expect(prompt).toContain('I2. Story, medium: Saved cards at checkout');

    const d = r.body.data;
    expect(d.strengths.map((p: { text: string }) => p.text)).toEqual(['Delivered saved cards at checkout before its due date, released in 2.0.', 'Customers praise quick refund handling.']);
    expect(d.growth).toHaveLength(1);
    expect(d.text).not.toMatch(/rate|4\/5|emotional/i);
    expect(JSON.stringify(d)).not.toMatch(/"(rating|finalRating|score)"/);
    // The rating is still the manager's alone: the draft changed nothing on the review.
    expect((await HrmsReview.findById(reviewId).lean())?.finalRating).toBeUndefined();
    expect((await call('jo', 'GET', `/hrms/reviews/${reviewId}/evidence-shown`)).body.data.aiDrafts).toBe(1);
  });

  it('flags biased, personal and unsupported wording, with and without AI', async () => {
    const text = 'Jo is aggressive in meetings and too emotional. She always misses deadlines, and since her maternity leave her attitude changed. Good job overall.';
    const kinds = checkWording(text).map((f) => [f.phrase.toLowerCase(), f.kind]);
    expect(kinds).toEqual([['aggressive', 'biased'], ['emotional', 'biased'], ['always', 'unsupported'], ['maternity', 'personal'], ['attitude', 'personality'], ['good job', 'vague']]);
    expect(checkWording('Shipped the refunds API two weeks early and cut support tickets by 30%.')).toEqual([]);

    reply = () => ({ flags: [{ phrase: 'misses deadlines', why: 'No example given', suggestion: 'Missed 2 of 9 sprint commitments (I2)' }, { phrase: 'not in the text', why: 'x', suggestion: 'y' }] });
    const r = await call('dev', 'POST', `/hrms/reviews/${reviewId}/wording-check`, { text });
    expect(r.status).toBe(200);
    const flags = r.body.data.flags.map((f: { phrase: string; source: string }) => `${f.phrase}:${f.source}`);
    expect(flags).toEqual(['aggressive:list', 'emotional:list', 'always:list', 'misses deadlines:ai', 'maternity:list', 'attitude:list', 'Good job:list']);

    // With the feature off, the list still runs and nothing goes to AI.
    await AiSettings.updateOne({ taskflowOrganizationId: org }, { $set: { 'features.review_helper.enabled': false } });
    sent = [];
    const off = await call('dev', 'POST', `/hrms/reviews/${reviewId}/wording-check`, { text });
    expect(off.body.data.flags).toHaveLength(6);
    expect(sent).toHaveLength(0);
    expect((await call('dev', 'GET', `/hrms/reviews/${reviewId}/evidence`)).body.data.aiAvailable).toBe(false);
    expect((await call('dev', 'POST', `/hrms/reviews/${reviewId}/ai/draft`)).status).toBeGreaterThanOrEqual(400);
  });
});
