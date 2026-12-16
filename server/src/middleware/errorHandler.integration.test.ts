/** AUT-87: bad input over HTTP is answered with 400 or 404 and what to fix, never 500. */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { apiRoutes } from '../routes';
import { errorHandler } from './errorHandler';
import { monitorError } from '../shared/monitorClient';
import { Role } from '../modules/roles/role.model';
import { User } from '../modules/auth/user.model';
import { Organization } from '../modules/organizations/organization.model';
import { OrganizationMember } from '../modules/organizations/organizationMember.model';
import { createToken } from '../modules/apiTokens/apiToken.service';

jest.mock('../shared/monitorClient', () => ({ ...jest.requireActual('../shared/monitorClient'), monitorError: jest.fn() }));
jest.setTimeout(180_000);

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let token = '';

async function call(method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, message: ((await res.json()) as { message?: string }).message };
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/api', apiRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const org = (await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() }))._id;
  const role = await Role.create({ name: 'Support', permissions: ['taskflow.service.kb.create'] });
  const user = await User.create({ email: 'a@example.com', name: 'A', password: 'Passw0rd!x', mustChangePassword: false, role: 'user', roleId: role._id });
  await OrganizationMember.create({ organization: org, user: user._id, role: 'org_admin', status: 'active' });
  token = (await createToken(String(user._id), String(org), { name: 't' })).token;
});
afterAll(async () => {
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});

it('names the missing field when a knowledge base article has no body', async () => {
  expect(await call('POST', '/service/kb', { title: 'x' })).toEqual({ status: 400, message: 'body: is required' });
  expect(monitorError).not.toHaveBeenCalled();
});

it.each([
  ['GET', '/projects/undefined'],
  ['POST', '/invitations/undefined/accept'],
])('%s %s is not found', async (method, path) => {
  expect((await call(method, path)).status).toBe(404);
  expect(monitorError).not.toHaveBeenCalled();
});
