import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { projectsRoutes } from './projects.routes';
import { errorHandler } from '../../middleware/errorHandler';
import { Role } from '../roles/role.model';
import { User } from '../auth/user.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { createToken } from '../apiTokens/apiToken.service';
import { Project } from './project.model';
import { Issue } from '../issues/issue.model';
import { ProjectMember } from './projectMember.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';

jest.mock('../../services/email.service', () => new Proxy({}, { get: (_t, name) => (name === '__esModule' ? true : name === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
const ids: Record<string, string> = {};
const tokens: Record<string, string> = {};

async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens[who]}` },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { success?: boolean; message?: string; data?: any } };
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/api/projects', projectsRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await flushAuditLogs();
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  const role = await Role.create({ name: 'Project creator', permissions: [TASK_FLOW_PERMISSIONS.PROJECT.PROJECT.CREATE] });
  const owner = await User.create({ email: 'owner@example.com', name: 'owner', password: 'Passw0rd!x', mustChangePassword: false });
  const org = await Organization.create({ name: 'Co', slug: 'co', createdBy: owner._id });
  for (const name of ['lead', 'outsider', 'developer']) {
    const u = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false, roleId: role._id });
    ids[name] = String(u._id);
    await OrganizationMember.create({ organization: org._id, user: u._id, role: 'org_member', status: 'active' });
    tokens[name] = (await createToken(ids[name], String(org._id), { name: 't' })).token;
  }
});

/** A project REL with an unreleased version 1.0, a Production environment and one issue in the version. */
async function releasableProject() {
  const created = await call('lead', 'POST', '/projects', { name: 'Project REL', key: 'REL', lead: ids.lead });
  expect(created.status).toBe(201);
  const projectId = String(created.body.data._id);
  const done = (created.body.data.statuses as Array<{ name: string }>).at(-1)!.name;
  await Project.updateOne(
    { _id: projectId },
    {
      $set: {
        versions: [{ id: 'v1', name: '1.0', status: 'unreleased' }],
        environments: [{ id: 'prod', name: 'Production', order: 0 }],
        releaseRules: [{ environmentId: 'prod', statusName: done }],
      },
    }
  );
  const issue = await Issue.create({ project: projectId, key: 'REL-1', title: 'Ship it', type: 'Task', status: 'Todo', priority: 'Medium', reporter: ids.lead, fixVersion: 'v1' });
  return { projectId, done, issueId: issue._id };
}

async function expectNothingReleased(projectId: string, issueId: unknown) {
  expect((await Issue.findById(issueId).lean())!.status).toBe('Todo');
  expect((await Project.findById(projectId).lean())!.versions[0].releasedAtByEnvironment?.prod).toBeUndefined();
}

describe('releasing a version needs the release right in the project (AUT-219)', () => {
  it('refuses a workspace member who is not in the project and changes nothing; the lead can release', async () => {
    const created = await call('lead', 'POST', '/projects', { name: 'Project REL', key: 'REL', lead: ids.lead });
    expect(created.status).toBe(201);
    const projectId = String(created.body.data._id);
    const done = (created.body.data.statuses as Array<{ name: string }>).at(-1)!.name;
    await Project.updateOne(
      { _id: projectId },
      {
        $set: {
          versions: [{ id: 'v1', name: '1.0', status: 'unreleased' }],
          environments: [{ id: 'prod', name: 'Production', order: 0 }],
          releaseRules: [{ environmentId: 'prod', statusName: done }],
        },
      }
    );
    const issue = await Issue.create({ project: projectId, key: 'REL-1', title: 'Ship it', type: 'Task', status: 'Todo', priority: 'Medium', reporter: ids.lead, fixVersion: 'v1' });
    const release = { versionId: 'v1', environmentId: 'prod' };

    const refused = await call('outsider', 'POST', `/projects/${projectId}/versions/release`, release);
    expect(refused.status).toBe(403);
    expect((await Issue.findById(issue._id).lean())!.status).toBe('Todo');
    expect((await Project.findById(projectId).lean())!.versions[0].releasedAtByEnvironment?.prod).toBeUndefined();

    const ok = await call('lead', 'POST', `/projects/${projectId}/versions/release`, release);
    expect(ok.status).toBe(200);
    expect(ok.body.data.updatedCount).toBe(1);
    expect((await Issue.findById(issue._id).lean())!.status).toBe(done);
  });

  it('refuses a project member without the release right and changes nothing (AUT-288)', async () => {
    const { projectId, issueId } = await releasableProject();
    await ProjectMember.create({
      project: projectId,
      user: ids.developer,
      permissions: ['issue.issue.read', 'issue.issue.list', 'issue.issue.update', 'version.version.read'],
    });
    const refused = await call('developer', 'POST', `/projects/${projectId}/versions/release`, { versionId: 'v1', environmentId: 'prod' });
    expect(refused.status).toBe(403);
    expect(refused.body.message).toBe('Insufficient permissions for this project');
    await expectNothingReleased(projectId, issueId);
  });

  it('refuses to release in an archived project, even for the lead, and changes nothing (AUT-288)', async () => {
    const { projectId, issueId } = await releasableProject();
    await Project.updateOne({ _id: projectId }, { $set: { archived: true } });
    const refused = await call('lead', 'POST', `/projects/${projectId}/versions/release`, { versionId: 'v1', environmentId: 'prod' });
    expect(refused.status).toBe(409);
    await expectNothingReleased(projectId, issueId);
  });
});
