import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { projectsRoutes } from './projects.routes';
import { coreRoutes } from '../core/core.routes';
import { errorHandler } from '../../middleware/errorHandler';
import { Role } from '../roles/role.model';
import { User } from '../auth/user.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { createToken } from '../apiTokens/apiToken.service';
import { Project } from './project.model';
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
  app.use('/api/core', coreRoutes);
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

/**
 * creator: may create projects but cannot list users (no auth.user.list).
 * colleague: a workspace member. disabled: a disabled member. outsider: not in the workspace.
 */
beforeEach(async () => {
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  const role = await Role.create({ name: 'Project creator', permissions: [TASK_FLOW_PERMISSIONS.PROJECT.PROJECT.CREATE] });
  const owner = await User.create({ email: 'owner@example.com', name: 'owner', password: 'Passw0rd!x', mustChangePassword: false });
  const org = await Organization.create({ name: 'Co', slug: 'co', createdBy: owner._id });
  for (const name of ['creator', 'colleague', 'disabled', 'bot', 'outsider']) {
    const u = await User.create({
      email: `${name}@example.com`,
      name,
      password: 'Passw0rd!x',
      mustChangePassword: false,
      roleId: role._id,
      enabled: name !== 'disabled',
      isServiceAccount: name === 'bot',
    });
    ids[name] = String(u._id);
    if (name !== 'outsider') await OrganizationMember.create({ organization: org._id, user: u._id, role: 'org_member', status: 'active' });
  }
  tokens.creator = (await createToken(ids.creator, String(org._id), { name: 't' })).token;
});

describe('project lead picker and rules (AUT-77)', () => {
  it('lists the workspace people for someone who cannot list users', async () => {
    const res = await call('creator', 'GET', '/core/people');
    expect(res.status).toBe(200);
    expect(res.body.data.map((p: { name: string }) => p.name).sort()).toEqual(['colleague', 'creator']);
    expect(res.body.data[0]).toEqual(expect.objectContaining({ _id: expect.any(String), email: expect.any(String) }));
  });

  it('a new project takes only a workspace member as lead, and the lead becomes a member', async () => {
    for (const who of ['outsider', 'disabled', 'bot']) {
      const bad = await call('creator', 'POST', '/projects', { name: 'App', key: 'APP', lead: ids[who] });
      expect(bad.status).toBe(400);
      expect(bad.body.message).toMatch(/active member of this workspace/);
    }
    expect(await Project.countDocuments()).toBe(0);

    const ok = await call('creator', 'POST', '/projects', { name: 'App', key: 'APP', lead: ids.colleague });
    expect(ok.status).toBe(201);
    const projectId = ok.body.data._id;
    expect(await ProjectMember.exists({ project: projectId, user: ids.colleague })).toBeTruthy();
    // The creator keeps access to the project they made.
    expect(await ProjectMember.exists({ project: projectId, user: ids.creator })).toBeTruthy();
  });

  it('without a lead, the person creating the project leads it (AUT-285)', async () => {
    const res = await call('creator', 'POST', '/projects', { name: 'Kaniyan', key: 'KAN' });
    expect(res.status).toBe(201);
    expect(String(res.body.data.lead)).toBe(ids.creator);
    expect(await ProjectMember.exists({ project: res.body.data._id, user: ids.creator })).toBeTruthy();
  });

  it('changing the lead checks the workspace and adds the new lead to the members', async () => {
    const created = await call('creator', 'POST', '/projects', { name: 'App', key: 'APP', lead: ids.creator });
    expect(created.status).toBe(201);
    const projectId = created.body.data._id;

    const bad = await call('creator', 'PATCH', `/projects/${projectId}`, { lead: ids.outsider });
    expect(bad.status).toBe(400);
    expect(String((await Project.findById(projectId).lean())!.lead)).toBe(ids.creator);

    const ok = await call('creator', 'PATCH', `/projects/${projectId}`, { lead: ids.colleague });
    expect(ok.status).toBe(200);
    expect(ok.body.data.lead._id).toBe(ids.colleague);
    expect(await ProjectMember.exists({ project: projectId, user: ids.colleague })).toBeTruthy();
  });
});
