/** AUT-92: converting a lead has its own permission, and existing roles keep working. */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { crmRoutes } from './crm.routes';
import { errorHandler } from '../../middleware/errorHandler';
import { Role } from '../roles/role.model';
import { User } from '../auth/user.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { createToken } from '../apiTokens/apiToken.service';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { migrateLeadConvertPermissionIfNeeded } from '../../migrations/migrateLeadConvertPermission';
import { ensureDefaultPipeline } from './pipelines/pipelines.service';
import { CrmLead } from './models/crmLead.model';

jest.mock('../../services/email.service', () => new Proxy({}, { get: (_t, name) => (name === '__esModule' ? true : name === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const { LEAD } = TASK_FLOW_PERMISSIONS.TASKFLOW.CRM;
const EDITOR = [LEAD.LIST, LEAD.READ, LEAD.CREATE, LEAD.UPDATE];

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let orgId: mongoose.Types.ObjectId;

/** Someone with these role permissions, and how they call the API. */
async function person(name: string, permissions: string[], permissionOverrides = { granted: [] as string[], revoked: [] as string[] }) {
  const role = await Role.create({ name, permissions });
  const u = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false, roleId: role._id, permissionOverrides });
  await OrganizationMember.create({ organization: orgId, user: u._id, role: 'org_member', status: 'active' });
  const { token } = await createToken(String(u._id), String(orgId), { name: 't' });
  const call = async (method: string, path: string, body: unknown) =>
    (await fetch(`${base}/api/crm${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body) })).status;
  const newLead = async () =>
    String((await CrmLead.create({ taskflowOrganizationId: orgId, title: `Lead of ${name}`, companyName: name, contactName: 'Omar', contactEmail: `omar@${name}.test`, source: 'website', status: 'qualified', assigneeId: u._id }))._id);
  return { call, newLead, convert: async (lead?: string) => call('POST', `/leads/${lead ?? (await newLead())}/convert`, {}) };
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/api/crm', crmRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await flushAuditLogs();
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  orgId = (await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() }))._id as mongoose.Types.ObjectId;
  await ensureDefaultPipeline(String(orgId));
});

it('someone who may edit leads cannot convert them without the convert permission', async () => {
  const junior = await person('junior', EDITOR);
  const lead = await junior.newLead();
  expect(await junior.call('PATCH', `/leads/${lead}`, { title: 'Edited' })).toBe(200);
  expect(await junior.convert(lead)).toBe(403);
  expect((await CrmLead.findById(lead).lean())!.status).toBe('qualified');

  const senior = await person('senior', [...EDITOR, LEAD.CONVERT]);
  expect(await senior.convert()).toBe(200);
  // Still only leads within their reach (AUT-29).
  expect(await senior.convert(lead)).toBe(404);
});

it('existing roles and personal rights keep what they could do, once', async () => {
  const sales = await person('sales', EDITOR);
  const reader = await person('reader', [LEAD.LIST, LEAD.READ]);
  const granted = await person('granted', [LEAD.LIST, LEAD.READ], { granted: [LEAD.UPDATE], revoked: [] });
  const revoked = await person('revoked', EDITOR, { granted: [], revoked: [LEAD.UPDATE] });

  expect(await migrateLeadConvertPermissionIfNeeded()).toEqual({ roles: 2, users: 2 });
  expect(await sales.convert()).toBe(200);
  expect(await granted.convert()).toBe(200);
  expect(await reader.convert()).toBe(403);
  expect(await revoked.convert()).toBe(403);

  // An administrator takes it away; the next start does not give it back.
  await Role.updateOne({ name: 'sales' }, { $pull: { permissions: LEAD.CONVERT } });
  expect(await migrateLeadConvertPermissionIfNeeded()).toEqual({ roles: 0, users: 0 });
  expect(await sales.convert()).toBe(403);
});
