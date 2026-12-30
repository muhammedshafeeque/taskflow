/**
 * AUT-292: adding and removing issue links needs issue update on the issue, and read on the issue it links to.
 * Someone who may only read the issue gets 403 and the links stay as they were.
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
import { Issue } from './issue.model';
import { IssueLink } from './issueLink.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { createToken } from '../apiTokens/apiToken.service';
import { createDefaultDesignations } from '../projects/projectDesignation.service';
import { ensureUserIsDefaultProjectMember } from '../projects/projectInvitations.service';
import { ProjectMember } from '../projects/projectMember.model';
import { ALL_PROJECT_PERMISSIONS, PROJECT_PERMISSIONS } from '../../shared/constants/permissions';

jest.setTimeout(180_000);

let mongo: MongoMemoryServer;
let server: http.Server;
let base = '';
const tokens: Record<'ana' | 'vi', string> = { ana: '', vi: '' };
let one = '';
let two = '';
let secret = '';

type Json = { success?: boolean; message?: string; data?: any }; // eslint-disable-line @typescript-eslint/no-explicit-any
async function req(as: keyof typeof tokens, method: string, path: string, body?: unknown): Promise<{ status: number; body: Json }> {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { Authorization: `Bearer ${tokens[as]}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Json };
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const [ana, vi] = await User.create([
    { email: 'ana@example.com', name: 'Ana', mustChangePassword: false },
    { email: 'vi@example.com', name: 'Vi', mustChangePassword: false },
  ]);
  const org = await Organization.create({ name: 'Studio', slug: 'studio', createdBy: ana._id });
  for (const u of [ana, vi]) await OrganizationMember.create({ organization: org._id, user: u._id, role: 'org_member', status: 'active' });
  const p = await Project.create({ name: 'App', key: 'APP', lead: ana._id, taskflowOrganizationId: org._id });
  const q = await Project.create({ name: 'Ops', key: 'OPS', lead: ana._id, taskflowOrganizationId: org._id });
  for (const proj of [p, q]) await createDefaultDesignations(String(proj._id));
  for (const u of [ana, vi]) await ensureUserIsDefaultProjectMember(String(p._id), String(u._id));
  await ensureUserIsDefaultProjectMember(String(q._id), String(ana._id));
  await ensureUserIsDefaultProjectMember(String(q._id), String(vi._id));
  await ProjectMember.updateOne({ project: p._id, user: ana._id }, { $set: { permissions: [...ALL_PROJECT_PERMISSIONS] } });
  await ProjectMember.updateOne({ project: q._id, user: ana._id }, { $set: { permissions: [...ALL_PROJECT_PERMISSIONS] } });
  // Vi may only read issues in APP, and may not even read them in OPS.
  await ProjectMember.updateOne({ project: p._id, user: vi._id }, { $set: { permissions: [PROJECT_PERMISSIONS.ISSUE.ISSUE.READ] } });
  await ProjectMember.updateOne({ project: q._id, user: vi._id }, { $set: { permissions: [] } });
  const mk = (project: unknown, key: string) => Issue.create({ project, key, title: key, reporter: ana._id, status: 'Todo', type: 'Task' });
  one = String((await mk(p._id, 'APP-1'))._id);
  two = String((await mk(p._id, 'APP-2'))._id);
  secret = String((await mk(q._id, 'OPS-1'))._id);
  tokens.ana = (await createToken(String(ana._id), String(org._id), { name: 'a' })).token;
  tokens.vi = (await createToken(String(vi._id), String(org._id), { name: 'v' })).token;
});

afterAll(async () => {
  await flushAuditLogs();
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('issue links need update permission (AUT-292)', () => {
  it('a read-only member can see links but not add one', async () => {
    expect((await req('vi', 'GET', `/issues/${one}/links`)).status).toBe(200);
    const r = await req('vi', 'POST', `/issues/${one}/links`, { targetIssueId: two, linkType: 'blocks' });
    expect(r.status).toBe(403);
    expect(await IssueLink.countDocuments({})).toBe(0);
  });

  it('nor remove or change one', async () => {
    const made = await req('ana', 'POST', `/issues/${one}/links`, { targetIssueId: two, linkType: 'blocks' });
    expect(made.status).toBe(201);
    const linkId = String(made.body.data._id);
    expect((await req('vi', 'DELETE', `/issues/${one}/links/${linkId}`)).status).toBe(403);
    expect((await req('vi', 'DELETE', `/issues/${two}/links/${linkId}`)).status).toBe(403);
    expect((await req('vi', 'PATCH', `/issues/${one}/links/${linkId}`, { lagDays: 2 })).status).toBe(403);
    expect(await IssueLink.exists({ _id: linkId })).not.toBeNull();
    expect((await req('ana', 'DELETE', `/issues/${one}/links/${linkId}`)).status).toBe(200);
    expect(await IssueLink.exists({ _id: linkId })).toBeNull();
  });

  it('linking to an issue the caller can’t read is refused', async () => {
    await ProjectMember.updateOne(
      { project: (await Issue.findById(one).lean())!.project, user: (await User.findOne({ email: 'vi@example.com' }).lean())!._id },
      { $set: { permissions: [PROJECT_PERMISSIONS.ISSUE.ISSUE.READ, PROJECT_PERMISSIONS.ISSUE.ISSUE.UPDATE] } }
    );
    expect((await req('vi', 'POST', `/issues/${one}/links`, { targetIssueId: secret, linkType: 'relates_to' })).status).toBe(403);
    const ok = await req('vi', 'POST', `/issues/${one}/links`, { targetIssueId: two, linkType: 'relates_to' });
    expect(ok.status).toBe(201);
  });
});
