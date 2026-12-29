import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

const notifyUser = jest.fn().mockResolvedValue(undefined);
jest.mock('../../notifications/notificationDispatch.service', () => ({ notifyUser: (...a: unknown[]) => notifyUser(...a) }));

import { assetsRoutes } from '../assets.routes';
import { errorHandler } from '../../../middleware/errorHandler';
import { User } from '../../auth/user.model';
import { Organization } from '../../organizations/organization.model';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { createToken } from '../../apiTokens/apiToken.service';
import { CustomerOrg } from '../../customer-portal/customer-org/customerOrg.model';
import { CrmContract } from '../../crm/models/crmContract.model';
import { SlaPolicy } from '../../service-desk/models/slaPolicy.model';
import { ServiceTicket } from '../../service-desk/models/serviceTicket.model';
import { ResourceTeam } from '../../resources/models/resourceTeam.model';
import { remindCiExpiry } from '../../reminders/reminders.service';

jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let token = '';
let orgOid: mongoose.Types.ObjectId;

async function call(method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { success?: boolean; message?: string; data?: any } };
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/api/assets', assetsRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  notifyUser.mockClear();
  const org = await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() });
  orgOid = org._id as mongoose.Types.ObjectId;
  const u = await User.create({ email: 'boss@example.com', name: 'Boss', password: 'Passw0rd!x', mustChangePassword: false, role: 'admin' });
  await OrganizationMember.create({ organization: org._id, user: u._id, role: 'org_admin', status: 'active' });
  token = (await createToken(String(u._id), String(org._id), { name: 't' })).token;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongo?.stop();
});

async function typeId(key: string): Promise<string> {
  const types = (await call('GET', '/assets/cmdb/types')).body.data as Array<{ _id: string; key: string }>;
  return types.find((t) => t.key === key)!._id;
}

describe('CMDB items, relations and impact (AUT-207)', () => {
  it('models Northwind Portal on web-01 and db-01 and shows who is affected when db-01 fails', async () => {
    const northwind = await CustomerOrg.create({ taskflowOrganizationId: orgOid, name: 'Northwind', slug: 'northwind', contactEmail: 'it@northwind.test', createdBy: new mongoose.Types.ObjectId() });
    const sla = await SlaPolicy.create({ taskflowOrganizationId: orgOid, name: 'Gold 4h', targets: [] });
    await CrmContract.create({ taskflowOrganizationId: orgOid, title: 'Northwind support', customerOrgId: northwind._id, status: 'active', startDate: new Date('2026-01-01'), slaPolicyId: sla._id });
    await ServiceTicket.create({ taskflowOrganizationId: orgOid, subject: 'Portal slow', customerOrgId: northwind._id, status: 'open', priority: 'high', queue: 'support' });

    const types = (await call('GET', '/assets/cmdb/types')).body.data as Array<{ key: string }>;
    expect(types.map((t) => t.key).sort()).toEqual(['application', 'certificate', 'cloud_account', 'database', 'domain', 'server', 'service', 'vm']);

    const portal = (await call('POST', '/assets/cmdb/items', { name: 'Northwind Portal', typeId: await typeId('application'), customerOrgIds: [String(northwind._id)] })).body.data;
    const web = (await call('POST', '/assets/cmdb/items', { name: 'web-01', typeId: await typeId('server'), hostname: 'WEB-01', attributes: { os: 'Ubuntu 24.04', cpu: '4' } })).body.data;
    const db = (await call('POST', '/assets/cmdb/items', { name: 'db-01', typeId: await typeId('database'), attributes: { engine: 'postgres', credentials: 'vault://prod/db01' } })).body.data;
    expect(portal.ciKey).toBe('CI-0001');
    expect(web.hostname).toBe('web-01');
    expect(web.attributes.cpu).toBe(4);

    expect((await call('POST', '/assets/cmdb/relations', { fromCiId: portal._id, toCiId: web._id, kind: 'runs_on' })).status).toBe(201);
    expect((await call('POST', '/assets/cmdb/relations', { fromCiId: portal._id, toCiId: db._id, kind: 'depends_on' })).status).toBe(201);
    // A loop is refused.
    expect((await call('POST', '/assets/cmdb/relations', { fromCiId: db._id, toCiId: portal._id, kind: 'depends_on' })).status).toBe(400);

    const impact = (await call('GET', `/assets/cmdb/items/${db._id}/impact`)).body.data;
    expect(impact.downstream.map((d: { name: string }) => d.name)).toEqual(['Northwind Portal']);
    expect(impact.customers).toEqual([{ _id: String(northwind._id), name: 'Northwind', contracts: [expect.objectContaining({ title: 'Northwind support', sla: 'Gold 4h' })] }]);
    expect(impact.openTickets.map((t: { subject: string }) => t.subject)).toEqual(['Portal slow']);

    const detail = (await call('GET', `/assets/cmdb/items/${db._id}`)).body.data;
    expect(detail.attributes.credentials).toBe('vault://••••db01');
    expect(detail.relations).toHaveLength(1);
    expect(detail.history.map((h: { kind: string }) => h.kind).sort()).toEqual(['created', 'relation_added']);

    await call('PATCH', `/assets/cmdb/items/${db._id}`, { lifecycle: 'maintenance', attributes: { version: '16' } });
    const after = (await call('GET', `/assets/cmdb/items/${db._id}`)).body.data;
    expect(after.history[0].kind).toBe('updated');
    expect(after.history[0].changes.map((c: { field: string }) => c.field).sort()).toEqual(['attributes.version', 'lifecycle']);
  });

  it('checks type fields and refuses deleting a type in use', async () => {
    expect((await call('POST', '/assets/cmdb/items', { name: 'cert', typeId: await typeId('certificate'), attributes: {} })).status).toBe(400);
    const t = (await call('POST', '/assets/cmdb/types', { name: 'Firewall rule', fields: [{ label: 'Port', type: 'number', required: true }] })).body.data;
    expect(t.key).toBe('firewall_rule');
    expect((await call('POST', '/assets/cmdb/items', { name: 'r1', typeId: t._id, attributes: { port: 'abc' } })).status).toBe(400);
    expect((await call('POST', '/assets/cmdb/items', { name: 'r1', typeId: t._id, attributes: { port: 443 } })).status).toBe(201);
    expect((await call('DELETE', `/assets/cmdb/types/${t._id}`)).status).toBe(409);
  });

  it('reminds the owner team before a certificate expires', async () => {
    const lead = await User.create({ email: 'lead@example.com', name: 'Lead', password: 'Passw0rd!x', mustChangePassword: false });
    const team = await ResourceTeam.create({ taskflowOrganizationId: orgOid, name: 'Infra', leadId: lead._id });
    const soon = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const res = await call('POST', '/assets/cmdb/items', { name: 'portal cert', typeId: await typeId('certificate'), ownerTeamId: String(team._id), attributes: { commonName: 'portal.northwind.com', expiresOn: soon } });
    expect(res.status).toBe(201);
    expect(res.body.data.expiresOn).toBeTruthy();
    expect(await remindCiExpiry()).toBe(1);
    expect(notifyUser.mock.calls[0][0]).toEqual(expect.objectContaining({ userId: String(lead._id), title: 'Expires soon: portal cert' }));
    expect(await remindCiExpiry()).toBe(0);
  });
});
