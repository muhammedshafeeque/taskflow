/**
 * AUT-190: HR builds a pulse survey with an eNPS question; everyone is asked; answers carry no name; results show for
 * Engineering (six answers) but not for Sales (two, under the minimum of five); a second answer is refused; people
 * who reach 30 days are asked the onboarding survey; and a reminder goes out before a round closes.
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
import { HrmsSurveyResponse, HrmsSurveyRound } from './models/hrmsSurvey.model';
import { enps, runSurveySchedule } from './surveys.service';
import { notifyUser } from '../notifications/notificationDispatch.service';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let org: mongoose.Types.ObjectId;
const emp: Record<string, string> = {};
const uid: Record<string, string> = {};
const token: Record<string, string> = {};
const call = async (who: string, method: string, path: string, body?: unknown) => {
  const r = await fetch(base + path, { method, headers: { Authorization: `Bearer ${token[who]}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as { data?: any; message?: string } };
};

const PEOPLE = [
  ['hana', 'HR'],
  ['e1', 'Engineering'], ['e2', 'Engineering'], ['e3', 'Engineering'], ['e4', 'Engineering'], ['e5', 'Engineering'], ['e6', 'Engineering'],
  ['s1', 'Sales'], ['s2', 'Sales'],
] as const;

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
afterAll(async () => {
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  jest.clearAllMocks();
  await mongoose.connection.dropDatabase();
  org = (await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() }))._id as mongoose.Types.ObjectId;
  const hr = await Role.create({ name: 'HR', permissions: ['taskflow.hr.dashboard.read', 'taskflow.hr.policy.manage', 'taskflow.self.profile.read'] });
  const staff = await Role.create({ name: 'Staff', permissions: ['taskflow.self.profile.read'] });
  let n = 0;
  for (const [name, department] of PEOPLE) {
    const user = await User.create({ email: `${name}@co.test`, name, password: 'Passw0rd!x', mustChangePassword: false, roleId: name === 'hana' ? hr._id : staff._id });
    uid[name] = String(user._id);
    await OrganizationMember.create({ organization: org, user: user._id, role: 'org_member', status: 'active' });
    token[name] = (await createToken(String(user._id), String(org), { name: 't' })).token;
    emp[name] = String((await HrmsEmployee.create({ taskflowOrganizationId: org, userId: user._id, employeeCode: `E${++n}`, name, email: `${name}@co.test`, department, joinedDate: new Date('2024-04-01'), status: 'active' }))._id);
  }
});

const QUESTIONS = [
  { key: 'nps', kind: 'enps', text: 'How likely are you to recommend working here?' },
  { key: 'mood', kind: 'rating', text: 'How was your month?' },
  { key: 'note', kind: 'text', text: 'Anything else?' },
];

describe('pulse surveys (AUT-190)', () => {
  it('works out eNPS from the 0 to 10 scores', () => {
    expect(enps([10, 9, 8, 7, 6, 0])).toBe(0);
    expect(enps([10, 10, 9, 3])).toBe(50);
    expect(enps([])).toBeNull();
  });

  it('asks everyone, keeps answers nameless, and shows only groups at the minimum size', async () => {
    const created = await call('hana', 'POST', '/hrms/surveys', { title: 'December pulse', questions: QUESTIONS });
    expect(created.status).toBe(201);
    const id = created.body.data._id;
    expect((await call('e1', 'POST', '/hrms/surveys', { title: 'x', questions: QUESTIONS })).status).toBe(403);
    await call('hana', 'POST', `/hrms/surveys/${id}/activate`);
    const invites = (notifyUser as jest.Mock).mock.calls.map((c) => c[0]).filter((c) => c.eventKey === 'hr_survey');
    expect(invites).toHaveLength(PEOPLE.length);

    const mine = await call('e1', 'GET', '/me/hr/surveys');
    expect(mine.body.data).toHaveLength(1);
    const roundId = mine.body.data[0].roundId;
    // A required question left out is refused, and nothing is counted.
    expect((await call('e1', 'POST', `/me/hr/surveys/${roundId}/answers`, { answers: { mood: 4 } })).status).toBe(400);

    const scores: Record<string, number> = { e1: 10, e2: 9, e3: 9, e4: 8, e5: 3, e6: 10, s1: 2, s2: 10 };
    for (const [who, nps] of Object.entries(scores)) {
      const r = await call(who, 'POST', `/me/hr/surveys/${roundId}/answers`, { answers: { nps, mood: 4, note: `note from ${who}` } });
      expect(r.status).toBe(200);
    }
    expect((await call('e1', 'POST', `/me/hr/surveys/${roundId}/answers`, { answers: { nps: 0, mood: 1 } })).status).toBe(409);
    expect((await call('e1', 'GET', '/me/hr/surveys')).body.data).toHaveLength(0);

    // No answer can be tied to a person: no user or employee on it, no time, and who answered is sorted by id.
    const rows = await HrmsSurveyResponse.find({}).lean();
    expect(rows).toHaveLength(8);
    for (const r of rows) {
      const keys = Object.keys(r);
      expect(keys).not.toEqual(expect.arrayContaining(['userId']));
      expect(keys.some((k) => /user|employee|createdAt|updatedAt/i.test(k))).toBe(false);
      expect(JSON.stringify(r)).not.toMatch(new RegExp(Object.values(emp).concat(Object.values(uid)).join('|')));
    }
    const round = (await HrmsSurveyRound.findById(roundId).lean())!;
    const answered = round.answered.map(String);
    expect(answered).toEqual([...answered].sort());

    const byDept = (await call('hana', 'GET', `/hrms/surveys/${id}/results?groupBy=department`)).body.data;
    expect(byDept.minGroupSize).toBe(5);
    const eng = byDept.groups.find((g: { group: string }) => g.group === 'Engineering');
    expect(eng.responses).toBe(6);
    // Engineering: four promoters (10, 9, 9, 10), one passive, one detractor, so (4 - 1) / 6.
    expect(eng.questions.find((q: { key: string }) => q.key === 'nps').enps).toBe(50);
    expect(eng.questions.find((q: { key: string }) => q.key === 'note').texts).toHaveLength(6);
    const sales = byDept.groups.find((g: { group: string }) => g.group === 'Sales');
    expect(sales.hidden).toBe(true);
    expect(sales.responses).toBeNull();
    expect(sales.questions).toBeUndefined();

    const all = (await call('hana', 'GET', `/hrms/surveys/${id}/results`)).body.data;
    expect(all.responses).toBe(8);
    const trend = (await call('hana', 'GET', `/hrms/surveys/${id}/trend`)).body.data;
    expect(trend.rounds[0]).toMatchObject({ label: 'once', responses: 8, invited: PEOPLE.length, enps: 38 });

    // A team agrees an action, and its owner is told.
    const acts = await call('hana', 'POST', `/hrms/surveys/${id}/actions`, { group: 'Engineering', text: 'Fewer meetings on Fridays', ownerUserId: uid.e1 });
    expect(acts.status).toBe(201);
    expect((notifyUser as jest.Mock).mock.calls.some((c) => c[0].userId === uid.e1 && c[0].title.includes('Action'))).toBe(true);
    // Questions stay as they are once people have answered.
    expect((await call('hana', 'PATCH', `/hrms/surveys/${id}`, { questions: QUESTIONS.slice(0, 1) })).status).toBe(409);
  });

  it('asks people at 30 days and reminds them before the round closes', async () => {
    const now = new Date('2026-12-20T09:00:00Z');
    await HrmsEmployee.updateOne({ _id: emp.e1 }, { $set: { joinedDate: new Date('2026-11-20T00:00:00Z') } });
    const id = (await call('hana', 'POST', '/hrms/surveys', { title: 'First month', kind: 'onboarding_30', questions: QUESTIONS.slice(1, 2), schedule: { openDays: 3 } })).body.data._id;
    await call('hana', 'POST', `/hrms/surveys/${id}/activate`);
    // An onboarding survey opens no round by itself.
    expect(await HrmsSurveyRound.countDocuments({})).toBe(0);
    await runSurveySchedule(now);
    const round = (await HrmsSurveyRound.findOne({}).lean())!;
    expect(round.invited.map(String)).toEqual([emp.e1]);
    expect((notifyUser as jest.Mock).mock.calls.filter((c) => c[0].eventKey === 'hr_survey').map((c) => c[0].userId)).toEqual([uid.e1]);
    // A second run on the same day asks no one twice.
    jest.clearAllMocks();
    await runSurveySchedule(now);
    expect((notifyUser as jest.Mock).mock.calls.filter((c) => c[0].title.startsWith('Survey'))).toHaveLength(0);
    // Two days before the round closes, the person who hasn't answered is reminded once.
    const nearEnd = new Date(round.closesAt.getTime() - DAYS(1));
    await runSurveySchedule(nearEnd);
    await runSurveySchedule(nearEnd);
    expect((notifyUser as jest.Mock).mock.calls.filter((c) => c[0].title.startsWith('Reminder'))).toHaveLength(1);
  });
});

function DAYS(n: number) {
  return n * 86_400_000;
}
