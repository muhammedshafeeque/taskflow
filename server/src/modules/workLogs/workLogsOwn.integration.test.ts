/**
 * AUT-291: a project member with the default Project Member designation can change and delete their own work logs,
 * but not anyone else's and not ones in a submitted or approved timesheet. Someone who may not log time can't either.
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
import { flushAuditLogs } from '../auditLogs/logAudit';
import { createToken } from '../apiTokens/apiToken.service';
import { createDefaultDesignations } from '../projects/projectDesignation.service';
import { ensureUserIsDefaultProjectMember } from '../projects/projectInvitations.service';
import { ProjectMember } from '../projects/projectMember.model';
import { ALL_PROJECT_PERMISSIONS, PROJECT_PERMISSIONS } from '../../shared/constants/permissions';
import { WorkLog } from './workLog.model';

jest.setTimeout(180_000);

let mongo: MongoMemoryServer;
let server: http.Server;
let base = '';
const tokens: Record<'ana' | 'bo' | 'cy', string> = { ana: '', bo: '', cy: '' };
let issueId = '';

type Json = { success?: boolean; message?: string; data?: any }; // eslint-disable-line @typescript-eslint/no-explicit-any
async function req(as: keyof typeof tokens, method: string, path: string, body?: unknown): Promise<{ status: number; body: Json }> {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { Authorization: `Bearer ${tokens[as]}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Json };
}
const today = () => new Date().toISOString().slice(0, 10);
async function log(as: keyof typeof tokens, minutes: number) {
  const r = await req(as, 'POST', `/issues/${issueId}/work-logs`, { minutesSpent: minutes, date: today() });
  expect(r.status).toBe(201);
  return String(r.body.data._id);
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const [ana, bo, cy] = await User.create([
    { email: 'ana@example.com', name: 'Ana', mustChangePassword: false },
    { email: 'bo@example.com', name: 'Bo', mustChangePassword: false },
    { email: 'cy@example.com', name: 'Cy', mustChangePassword: false },
  ]);
  const org = await Organization.create({ name: 'Studio', slug: 'studio', createdBy: ana._id });
  for (const u of [ana, bo, cy]) await OrganizationMember.create({ organization: org._id, user: u._id, role: 'org_member', status: 'active' });
  const p = await Project.create({ name: 'App', key: 'APP', lead: ana._id, taskflowOrganizationId: org._id });
  await createDefaultDesignations(String(p._id));
  for (const u of [ana, bo, cy]) await ensureUserIsDefaultProjectMember(String(p._id), String(u._id));
  await ProjectMember.updateOne({ project: p._id, user: ana._id }, { $set: { permissions: [...ALL_PROJECT_PERMISSIONS] } });
  // Cy may see time but not log it.
  await ProjectMember.updateOne({ project: p._id, user: cy._id }, { $set: { permissions: [PROJECT_PERMISSIONS.ISSUE.ISSUE.READ, PROJECT_PERMISSIONS.WORK_LOG.WORK_LOG.READ] } });
  issueId = String((await Issue.create({ project: p._id, key: 'APP-1', title: 'One', reporter: ana._id, status: 'Todo', type: 'Task' }))._id);
  tokens.ana = (await createToken(String(ana._id), String(org._id), { name: 'a' })).token;
  tokens.bo = (await createToken(String(bo._id), String(org._id), { name: 'b' })).token;
  tokens.cy = (await createToken(String(cy._id), String(org._id), { name: 'c' })).token;
});

afterAll(async () => {
  await flushAuditLogs();
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('members manage their own work logs (AUT-291)', () => {
  it('a default member edits and deletes their own time', async () => {
    const mine = await log('bo', 60);
    const edited = await req('bo', 'PATCH', `/issues/${issueId}/work-logs/${mine}`, { minutesSpent: 45 });
    expect(edited.status).toBe(200);
    expect(edited.body.data.minutesSpent).toBe(45);
    expect((await req('bo', 'DELETE', `/issues/${issueId}/work-logs/${mine}`)).status).toBe(200);
    expect(await WorkLog.exists({ _id: mine })).toBeNull();
  });

  it('but not someone else’s time', async () => {
    const anas = await log('ana', 30);
    expect((await req('bo', 'PATCH', `/issues/${issueId}/work-logs/${anas}`, { minutesSpent: 5 })).status).toBe(404);
    expect((await req('bo', 'DELETE', `/issues/${issueId}/work-logs/${anas}`)).status).toBe(404);
    expect((await WorkLog.findById(anas).lean())?.minutesSpent).toBe(30);
  });

  it('and not time in a submitted or approved timesheet', async () => {
    const mine = await log('bo', 20);
    await WorkLog.updateOne({ _id: mine }, { $set: { approvalStatus: 'submitted' } });
    expect((await req('bo', 'PATCH', `/issues/${issueId}/work-logs/${mine}`, { minutesSpent: 5 })).status).toBe(409);
    expect((await req('bo', 'DELETE', `/issues/${issueId}/work-logs/${mine}`)).status).toBe(404);
    expect(await WorkLog.exists({ _id: mine })).not.toBeNull();
  });

  it('someone who may not log time may not change it either', async () => {
    const mine = await log('ana', 10);
    await WorkLog.updateOne({ _id: mine }, { $set: { author: (await User.findOne({ email: 'cy@example.com' }).lean())!._id } });
    expect((await req('cy', 'PATCH', `/issues/${issueId}/work-logs/${mine}`, { minutesSpent: 5 })).status).toBe(403);
    expect((await req('cy', 'DELETE', `/issues/${issueId}/work-logs/${mine}`)).status).toBe(403);
  });
});
