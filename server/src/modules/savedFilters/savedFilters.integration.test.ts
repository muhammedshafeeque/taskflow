/** Saved views keep every part of the view, including the search text (AUT-86) and the priority order (AUT-75). */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { User } from '../auth/user.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { createToken } from '../apiTokens/apiToken.service';
import { Project } from '../projects/project.model';
import { ProjectMember } from '../projects/projectMember.model';
import { errorHandler } from '../../middleware/errorHandler';
import { savedFiltersRoutes } from './savedFilters.routes';

jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let token = '';
let projectId = '';

async function call(method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/saved-filters${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as { message?: string; data?: any } };
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/saved-filters', savedFiltersRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const u = await User.create({ email: 'dev@example.com', name: 'Dev', password: 'Passw0rd!x', mustChangePassword: false });
  const org = await Organization.create({ name: 'Co', slug: 'co', createdBy: u._id });
  await OrganizationMember.create({ organization: org._id, user: u._id, role: 'org_member', status: 'active' });
  token = (await createToken(String(u._id), String(org._id), { name: 't' })).token;
  const project = await Project.create({ name: 'App', key: 'APP', lead: u._id, taskflowOrganizationId: org._id });
  projectId = String(project._id);
  await ProjectMember.create({ project: project._id, user: u._id, permissions: ['issue.issue.read'] });
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('saved views keep the search (AUT-86)', () => {
  it('saves the search text and gives it back when the views are listed', async () => {
    const created = await call('POST', '/', {
      project: projectId,
      name: 'Login',
      filters: { status: ['To Do'], q: '  login  ', sort: 'rank' },
      quickFilter: 'open',
    });
    expect(created.status).toBe(201);
    expect(created.body.data.filters).toMatchObject({ q: 'login', sort: 'rank', status: ['To Do'] });

    const listed = await call('GET', `/?project=${projectId}`);
    expect(listed.status).toBe(200);
    const view = (listed.body.data as Array<{ name: string; filters: { q?: string } }>).find((v) => v.name === 'Login');
    expect(view?.filters.q).toBe('login');
  });

  it('changing a view can change or clear its search', async () => {
    const created = await call('POST', '/', { project: projectId, name: 'Bugs', filters: { q: 'crash' } });
    const id = created.body.data._id;
    const changed = await call('PATCH', `/${id}`, { filters: { q: 'timeout' } });
    expect(changed.status).toBe(200);
    expect(changed.body.data.filters.q).toBe('timeout');
    const cleared = await call('PATCH', `/${id}`, { filters: {} });
    expect(cleared.body.data.filters.q).toBeUndefined();
  });

  it('refuses a search longer than the list accepts', async () => {
    const res = await call('POST', '/', { project: projectId, name: 'Long', filters: { q: 'x'.repeat(501) } });
    expect(res.status).toBe(400);
  });
});
