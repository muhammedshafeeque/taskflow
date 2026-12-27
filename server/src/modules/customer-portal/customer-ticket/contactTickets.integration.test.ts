/** AUT-101: a portal user sees, answers and rates tickets support logged with them as the contact. */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../../../config/env';
import { errorHandler } from '../../../middleware/errorHandler';
import { apiRoutes } from '../../../routes';
import { sendCustomerEmail } from '../../../services/email.service';
import { createToken } from '../../apiTokens/apiToken.service';
import { flushAuditLogs } from '../../auditLogs/logAudit';
import { User } from '../../auth/user.model';
import { upsertContactByEmail } from '../../crm/contacts/contacts.service';
import { CrmAccount } from '../../crm/models/crmAccount.model';
import { CrmContact } from '../../crm/models/crmContact.model';
import { Organization } from '../../organizations/organization.model';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { Role } from '../../roles/role.model';
import { ServiceTicket } from '../../service-desk/models/serviceTicket.model';
import { CustomerOrg } from '../customer-org/customerOrg.model';
import { CustomerRole } from '../customer-role/customerRole.model';
import { CustomerUser } from '../customer-user/customerUser.model';
import { notifyUser } from '../../notifications/notificationDispatch.service';

jest.mock('../../../services/email.service', () => new Proxy({}, { get: (t: Record<string, unknown>, name: string) => (name === '__esModule' ? true : name === 'tfEmailWrap' ? (s: string) => s : (t[name] ??= jest.fn().mockResolvedValue(undefined))) }));
jest.mock('../../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let org: string;
const id: Record<string, string> = {};
const token: Record<string, string> = {};

async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token[who]}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}
const seen = async (who: string) => ((await call(who, 'GET', '/customer/tickets')).body.data.tickets as Array<{ subject: string }>).map((t) => t.subject);
const log = async (body: Record<string, unknown>) => (await call('lia', 'POST', '/service/tickets', { subject: 'Printer', ...body })).body.data;

async function customer(name: string, orgId: string, permissions: string[], email = `${name}@northwind.test`) {
  const role = await CustomerRole.create({ customerOrgId: orgId, name, permissions });
  const cu = await CustomerUser.create({ customerOrgId: orgId, name, email, password: 'Passw0rd!x', roleId: role._id, status: 'active' });
  id[name] = String(cu._id);
  token[name] = jwt.sign({ sub: id[name], userType: 'customer', type: 'access' }, env.jwtSecret, { expiresIn: '1h' });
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
  (sendCustomerEmail as jest.Mock).mockClear();
  const by = new mongoose.Types.ObjectId();
  org = String((await Organization.create({ name: 'Co', slug: 'co', createdBy: by }))._id);
  const role = await Role.create({ name: 'Support', permissions: ['taskflow.service.ticket.create', 'taskflow.service.ticket.read', 'taskflow.service.ticket.list', 'taskflow.service.ticket.update', 'taskflow.crm.contact.update'] });
  const lia = await User.create({ email: 'lia@example.com', name: 'lia', password: 'Passw0rd!x', mustChangePassword: false, roleId: role._id });
  await OrganizationMember.create({ organization: org, user: lia._id, role: 'org_member', status: 'active' });
  token.lia = (await createToken(String(lia._id), org, { name: 't' })).token;
  id.lia = String(lia._id);
  const mkOrg = async (name: string) => String((await CustomerOrg.create({ name, slug: name.toLowerCase(), contactEmail: `hi@${name}.test`, taskflowOrganizationId: org, createdBy: by }))._id);
  id.northwind = await mkOrg('Northwind');
  id.acme = await mkOrg('Acme');
  id.account = String((await CrmAccount.create({ taskflowOrganizationId: org, name: 'Northwind', customerOrgId: id.northwind }))._id);
  await customer('omar', id.northwind, ['requests:view_own']);
  await customer('nina', id.northwind, ['requests:view_own']);
  await customer('boss', id.northwind, ['requests:view_own', 'requests:view_all']);
  const c = await upsertContactByEmail(org, { email: 'omar@northwind.test', name: 'Omar', customerOrgId: id.northwind, customerUserId: id.omar });
  id.contact = String(c!._id);
});

it('Omar sees, answers and rates a ticket logged for him; others at Northwind do not', async () => {
  const t = await log({ contactId: id.contact });
  expect(String(t.accountId)).toBe(id.account);
  expect([await seen('omar'), await seen('nina'), await seen('boss')]).toEqual([['Printer'], [], ['Printer']]);
  expect((await call('nina', 'GET', `/customer/tickets/${t._id}`)).status).toBe(404);
  expect((await call('nina', 'POST', `/customer/tickets/${t._id}/comments`, { body: 'x' })).status).toBe(404);

  await call('lia', 'POST', `/service/tickets/${t._id}/comments`, { body: 'secret', internal: true });
  const replied = await call('omar', 'POST', `/customer/tickets/${t._id}/comments`, { body: 'Still broken' });
  expect(replied.body.data.ticket.comments.map((c: { body: string }) => c.body)).toEqual(['Still broken']);

  expect((await call('omar', 'POST', `/customer/tickets/${t._id}/csat`, { score: 5 })).status).toBe(400);
  await call('lia', 'PATCH', `/service/tickets/${t._id}`, { status: 'resolved' });
  expect((await call('nina', 'POST', `/customer/tickets/${t._id}/csat`, { score: 1 })).status).toBe(404);
  expect((await call('omar', 'POST', `/customer/tickets/${t._id}/csat`, { score: 5 })).status).toBe(200);
  expect((await ServiceTicket.findById(t._id).lean())?.csatScore).toBe(5);
});

it('a portal reply reopens a pending ticket and tells the assignee, as an email reply does (AUT-228)', async () => {
  const t = await log({ contactId: id.contact, assigneeId: id.lia });
  await call('lia', 'PATCH', `/service/tickets/${t._id}`, { status: 'pending' });
  (notifyUser as jest.Mock).mockClear();
  expect((await call('omar', 'POST', `/customer/tickets/${t._id}/comments`, { body: 'Here is the screenshot' })).status).toBe(200);
  expect((await ServiceTicket.findById(t._id).lean())?.status).toBe('open');
  expect(notifyUser).toHaveBeenCalledWith(expect.objectContaining({ userId: id.lia, title: 'Customer replied: Printer' }));
});

it('an internal ticket is hidden from everyone at the customer, and no rating request goes out', async () => {
  const t = await log({ contactId: id.contact, customerVisible: false });
  expect([await seen('omar'), await seen('boss')]).toEqual([[], []]);
  await call('lia', 'PATCH', `/service/tickets/${t._id}`, { status: 'resolved' });
  await new Promise((r) => setTimeout(r, 300));
  expect(sendCustomerEmail).not.toHaveBeenCalled();
  await call('lia', 'PATCH', `/service/tickets/${t._id}`, { customerVisible: true });
  expect(await seen('omar')).toEqual(['Printer']);
  // Tickets from before the switch have no value and stay visible.
  await ServiceTicket.collection.updateOne({ _id: new mongoose.Types.ObjectId(String(t._id)) }, { $unset: { customerVisible: 1 } });
  expect(await seen('omar')).toEqual(['Printer']);
});

it('a contact made in CRM matches by email until staff link it to someone, or to nobody', async () => {
  const nina = await CrmContact.create({ taskflowOrganizationId: org, name: 'Nina', email: 'nina@northwind.test' });
  const t = await log({});
  expect((await call('lia', 'PATCH', `/service/tickets/${t._id}`, { contactId: String(nina._id) })).status).toBe(200);
  expect(await seen('nina')).toEqual(['Printer']);

  const link = (customerUserId: string | null) => call('lia', 'PATCH', `/crm/contacts/${nina._id}`, { customerUserId });
  expect((await link(String(new mongoose.Types.ObjectId()))).status).toBe(400);
  await link(id.omar);
  expect([await seen('nina'), await seen('omar')]).toEqual([[], ['Printer']]);
  await link(null);
  expect([await seen('nina'), await seen('omar')]).toEqual([[], []]);
  // Opening the contact list re-syncs portal users; it must not undo what staff chose.
  await upsertContactByEmail(org, { email: 'nina@northwind.test', customerOrgId: id.northwind, customerUserId: id.nina });
  expect(await seen('nina')).toEqual([]);
  await call('lia', 'PATCH', `/service/tickets/${t._id}`, { contactId: '' });
  expect((await ServiceTicket.findById(t._id).lean())?.contactId).toBeUndefined();
});

it('the same email in another customer organisation neither sees the tickets nor takes the contact', async () => {
  await customer('omar2', id.acme, ['requests:view_own'], 'omar@northwind.test');
  await upsertContactByEmail(org, { email: 'omar@northwind.test', customerOrgId: id.acme, customerUserId: id.omar2 });
  await log({ contactId: id.contact });
  expect([await seen('omar'), await seen('omar2')]).toEqual([['Printer'], []]);
  const c = await CrmContact.findById(id.contact).lean();
  expect([String(c?.customerUserId), String(c?.customerOrgId)]).toEqual([id.omar, id.northwind]);
});

it('refuses a contact of another workspace', async () => {
  const other = await CrmContact.create({ taskflowOrganizationId: new mongoose.Types.ObjectId(), name: 'X' });
  expect((await call('lia', 'POST', '/service/tickets', { subject: 'x', contactId: String(other._id) })).status).toBe(400);
  expect((await call('lia', 'GET', '/service/ticket-contacts')).body.data.map((c: { name: string }) => c.name)).toEqual(['Omar']);
});
