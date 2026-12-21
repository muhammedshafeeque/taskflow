/**
 * AUT-115: the recruiting copilot. A hiring request yields an editable job description; CVs get evidence-backed match
 * summaries with protected fields provably removed before the AI sees them; interview kits exist per stage; notes
 * become the feedback form the interviewer confirms; every use is recorded; and nothing decides for a person.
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
import { TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';
import { createToken } from '../../apiTokens/apiToken.service';
import { flushAuditLogs } from '../../auditLogs/logAudit';
import { User } from '../../auth/user.model';
import { Organization } from '../../organizations/organization.model';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { Role } from '../../roles/role.model';
import { AiActivity, AiSettings } from '../../ai/layer/ai.models';
import { HrmsHiringRequest } from '../models/hrmsHiringRequest.model';
import { HrmsCandidate, HrmsJobOpening } from '../models/hrmsPeople.model';
import { HrmsSettings } from '../models/hrmsPolicy.model';

jest.mock('../../../services/ai.service', () => ({ ...jest.requireActual('../../../services/ai.service'), callModel: jest.fn() }));
jest.mock('../../../services/email.service', () => new Proxy({}, { get: (_t, name) => (name === '__esModule' ? true : name === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.mock('../../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const T = TASK_FLOW_PERMISSIONS.TASKFLOW;
const H = T.HR;

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let orgId = '';
let orgOid: mongoose.Types.ObjectId;
let jobId = '';
const id: Record<string, string> = {};
const token: Record<string, string> = {};
let sent: Array<{ system: string; user: string }> = [];
let aiReply: (system: string, user: string) => unknown = () => ({});

async function call(who: string | null, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${token[who]}` } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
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
    return { text: JSON.stringify(aiReply(r.system, r.user)), model: 'm', refused: false, usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 } };
  });
});
afterAll(async () => {
  await flushAuditLogs();
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongo?.stop();
});

/** helen recruits; ivan interviews only; olga recruits but without AI. */
beforeEach(async () => {
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  sent = [];
  const [recruiter, interviewer, noAi] = await Role.create([
    { name: 'Recruiter', permissions: [H.RECRUITMENT.MANAGE, H.RECRUITMENT.READ, H.SCOPE.ALL, T.AI.USE] },
    { name: 'Interviewer', permissions: [T.AI.USE] },
    { name: 'Recruiter without AI', permissions: [H.RECRUITMENT.MANAGE, H.RECRUITMENT.READ, H.SCOPE.ALL] },
  ]);
  const org = await Organization.create({ name: 'Northwind Studio', slug: 'northwind', createdBy: new mongoose.Types.ObjectId() });
  orgId = String(org._id);
  orgOid = org._id as mongoose.Types.ObjectId;
  for (const [name, role] of Object.entries({ helen: recruiter, ivan: interviewer, olga: noAi })) {
    const u = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false, roleId: role._id });
    await OrganizationMember.create({ organization: org._id, user: u._id, role: 'org_member', status: 'active' });
    id[name] = String(u._id);
    token[name] = (await createToken(id[name], orgId, { name: 't' })).token;
  }
  jobId = String((await HrmsJobOpening.create({
    taskflowOrganizationId: org._id, title: 'Frontend engineer', level: 'Senior', openings: 1, stages: ['Applied', 'Technical', 'Offer'], status: 'open',
    mustHaveSkills: ['React', 'TypeScript'], niceToHaveSkills: ['GraphQL'],
  }))._id);
});

const PRIVATE = {
  name: 'Anna Maria Kurian', email: 'anna.kurian@example.com', phone: '+91 98470 12345',
};
const CV = `Anna Maria Kurian
anna.kurian@example.com | +91 98470 12345 | https://annak.dev
![photo](https://cdn.example.com/anna.jpg)

Summary
Anna is a frontend engineer. She led the web team at ShopCo.

Date of birth: 12 March 1994
Gender: Female
Marital status: Married
Nationality: Indian
Religion: Christian
Address: 12 Rose Villa, MG Road, Kochi 682016

Experience
ShopCo (2018 - 2021): 5 yrs React and TypeScript, built the checkout used by 3 million shoppers.

Skills
React, TypeScript, Node.js`;
/** Nothing here may reach the AI provider. */
const FORBIDDEN = [/anna/i, /maria/i, /kurian/i, /98470/, /annak\.dev/i, /\.jpg/i, /1994/, /female/i, /\bshe\b/i, /married/i, /indian/i, /christian/i, /rose villa/i, /682016/, /kochi/i];

const newCandidate = (extra: Record<string, unknown> = {}) =>
  HrmsCandidate.create({ taskflowOrganizationId: orgOid, jobId, ...PRIVATE, stage: 'Applied', status: 'active', ...extra });

describe('recruiting copilot (AUT-115)', () => {
  it('drafts an editable job description from an approved hiring request', async () => {
    const draftReq = await HrmsHiringRequest.create({ taskflowOrganizationId: orgOid, title: 'Backend engineer', department: 'Platform', level: 'Senior', skills: ['Node.js', 'PostgreSQL'], justification: 'Payments team needs a second backend engineer.', requestedBy: id.helen, status: 'draft' });
    expect((await call('helen', 'POST', `/hrms/hiring-requests/${draftReq._id}/ai/job-description`)).status).toBe(409);
    await HrmsHiringRequest.updateOne({ _id: draftReq._id }, { $set: { status: 'approved' } });
    aiReply = () => ({ title: 'Senior backend engineer', summary: 'Build payments.', responsibilities: ['Own the payments API'], mustHave: ['Node.js', 'PostgreSQL'], niceToHave: [] });
    const r = await call('helen', 'POST', `/hrms/hiring-requests/${draftReq._id}/ai/job-description`);
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ title: 'Senior backend engineer', mustHave: ['Node.js', 'PostgreSQL'], description: expect.stringContaining('## What you need') });
    expect(sent[0].user).toContain('Skills: Node.js, PostgreSQL');
    expect(sent[0].user).toContain('Level: Senior');

    // The recruiter's edited text opens the job, with the request's skills as must-haves.
    const opened = await call('helen', 'POST', `/hrms/hiring-requests/${draftReq._id}/open-job`, { description: 'Edited by Helen' });
    expect(opened.status).toBe(200);
    expect(opened.body.data).toMatchObject({ description: 'Edited by Helen', level: 'Senior', mustHaveSkills: ['Node.js', 'PostgreSQL'] });
  });

  it('compares a CV with the job: protected fields never reach the AI, quotes are checked, and nobody is moved', async () => {
    // Even when the workspace keeps prompts in the AI log.
    await AiSettings.create({ taskflowOrganizationId: orgOid, logBodies: true });
    const c = await newCandidate({ cvText: CV });
    aiReply = () => ({
      summary: 'Shows both must-have skills.',
      mustHave: [
        { skill: 'React', status: 'met', evidence: ['5 yrs React and TypeScript, built the checkout'] },
        { skill: 'TypeScript', status: 'met', evidence: ['10 years of TypeScript at Google'] },
      ],
      niceToHave: [{ skill: 'GraphQL', status: 'missing', evidence: [] }],
    });
    const r = await call('helen', 'POST', `/hrms/candidates/${c._id}/ai/match`);
    expect(r.status).toBe(200);

    const toAi = sent.map((s) => `${s.system}\n${s.user}`).join('\n');
    for (const re of FORBIDDEN) expect(toAi).not.toMatch(re);
    expect(toAi).toContain('5 yrs React and TypeScript');

    expect(r.body.data.mustHave).toEqual([
      { skill: 'React', status: 'met', evidence: [{ quote: '5 yrs React and TypeScript, built the checkout', from: expect.any(Number), to: expect.any(Number) }] },
      { skill: 'TypeScript', status: 'unclear', evidence: [], note: 'No clear evidence in the CV' },
    ]);
    expect(r.body.data.removed.join(' ')).toMatch(/Age and date of birth/);

    const after = await HrmsCandidate.findById(c._id).lean();
    expect(after).toMatchObject({ stage: 'Applied', status: 'active' });
    expect(after!.aiMatch!.mustHave[0]).toMatchObject({ skill: 'React', status: 'met' });
    // The CV text is not listed with the candidate.
    const list = await call('helen', 'GET', `/hrms/jobs/${jobId}/candidates`);
    expect(list.body.data[0].cvText).toBeUndefined();
    expect(list.body.data[0].aiMatch.summary).toBe('Shows both must-have skills.');

    // AI text about a CV is never kept in the log.
    const act = await AiActivity.findOne({ feature: 'recruiting_copilot' }).select('+prompt +reply').lean();
    expect(act!.prompt).toBeUndefined();

    const audit = await call('helen', 'GET', `/hrms/candidates/${c._id}/ai-use`);
    expect(audit.body.data).toEqual([expect.objectContaining({ kind: 'cv_match', by: 'helen', removed: expect.arrayContaining([expect.stringMatching(/Gender$/)]) })]);
  });

  it('needs the job skills and the CV first, AI rights, and recruitment rights', async () => {
    const c = await newCandidate();
    expect((await call('helen', 'POST', `/hrms/candidates/${c._id}/ai/match`)).body.message).toMatch(/CV as text/);
    await HrmsJobOpening.updateOne({ _id: jobId }, { $set: { mustHaveSkills: [] } });
    await HrmsCandidate.updateOne({ _id: c._id }, { $set: { cvText: CV } });
    expect((await call('helen', 'POST', `/hrms/candidates/${c._id}/ai/match`)).body.message).toMatch(/must-have skills/);
    await HrmsJobOpening.updateOne({ _id: jobId }, { $set: { mustHaveSkills: ['React'] } });
    expect((await call('olga', 'POST', `/hrms/candidates/${c._id}/ai/match`)).status).toBe(403);
    expect((await call('ivan', 'POST', `/hrms/candidates/${c._id}/ai/match`)).status).toBe(403);
    expect(sent).toHaveLength(0);
  });

  it('drafts an interview kit per stage, which a recruiter saves', async () => {
    aiReply = () => ({ questions: [{ skill: 'react', question: 'How do you keep a big form fast?', goodAnswer: 'Memoisation and splitting state' }] });
    const r = await call('helen', 'POST', `/hrms/jobs/${jobId}/ai/interview-kit`, { stage: 'Technical' });
    expect(r.status).toBe(200);
    expect(r.body.data.questions).toEqual([{ skill: 'React', question: 'How do you keep a big form fast?', goodAnswer: 'Memoisation and splitting state' }]);
    expect((await call('helen', 'POST', `/hrms/jobs/${jobId}/ai/interview-kit`, { stage: 'Lunch' })).status).toBe(400);
    const saved = await call('helen', 'PUT', `/hrms/jobs/${jobId}/interview-kits/Technical`, { questions: r.body.data.questions });
    expect(saved.status).toBe(200);
    expect((await HrmsJobOpening.findById(jobId).lean())!.interviewKits).toEqual([expect.objectContaining({ stage: 'Technical', questions: r.body.data.questions })]);
  });

  it('turns the interviewer\'s notes into the feedback form, which only they confirm, and the stage stays', async () => {
    const c = await newCandidate({ interviews: [{ at: new Date(), interviewerIds: [id.ivan] }] });
    const interviewId = String(c.interviews[0]._id);
    aiReply = () => ({ strengths: ['Clear React answers'], concerns: ['Little testing'], recommendation: 'yes', rating: 4, feedback: 'Solid frontend skills.' });
    const r = await call('ivan', 'POST', `/hrms/candidates/${c._id}/interviews/${interviewId}/ai/feedback`, { notes: 'Anna was great on React. She has not written many tests.' });
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ strengths: ['Clear React answers'], recommendation: 'yes', rating: 4 });
    expect(sent[0].user).not.toMatch(/anna|\bshe\b/i);
    // Nothing is saved until the interviewer confirms.
    expect((await HrmsCandidate.findById(c._id).lean())!.interviews[0].recommendation).toBeUndefined();

    const ok = await call('ivan', 'PUT', `/hrms/candidates/${c._id}/interviews/${interviewId}/feedback`, { ...r.body.data, recommendation: 'strong_yes', aiAssisted: true });
    expect(ok.status).toBe(200);
    const saved = (await HrmsCandidate.findById(c._id).lean())!;
    expect(saved.interviews[0]).toMatchObject({ recommendation: 'strong_yes', rating: 4, strengths: ['Clear React answers'], concerns: ['Little testing'], aiAssisted: true });
    expect(saved).toMatchObject({ stage: 'Applied', status: 'active' });
  });

  it('a stranger to the interview gets 404', async () => {
    const [stranger] = await Role.create([{ name: 'Member', permissions: [T.AI.USE] }]);
    const u = await User.create({ email: 'sam@example.com', name: 'sam', password: 'Passw0rd!x', mustChangePassword: false, roleId: stranger._id });
    await OrganizationMember.create({ organization: orgOid, user: u._id, role: 'org_member', status: 'active' });
    token.sam = (await createToken(String(u._id), orgId, { name: 't' })).token;
    const c = await newCandidate({ interviews: [{ at: new Date(), interviewerIds: [id.ivan] }] });
    const path = `/hrms/candidates/${c._id}/interviews/${c.interviews[0]._id}`;
    expect((await call('sam', 'POST', `${path}/ai/feedback`, { notes: 'x' })).status).toBe(404);
    expect((await call('sam', 'PUT', `${path}/feedback`, { recommendation: 'no' })).status).toBe(404);
    expect(sent).toHaveLength(0);
  });

  it('tells candidates on the careers page that AI assists, when the workspace says so', async () => {
    await HrmsSettings.create({ taskflowOrganizationId: orgOid, careersPageEnabled: true });
    expect((await call(null, 'GET', '/public/careers/northwind')).body.data.aiNotice).toBeNull();
    await HrmsSettings.updateOne({ taskflowOrganizationId: orgOid }, { $set: { aiRecruitingNotice: true } });
    const page = await call(null, 'GET', '/public/careers/northwind');
    expect(page.body.data.aiNotice).toMatch(/a person reviews every application/);
  });
});
