import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

jest.mock('../../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));

import { Organization } from '../../organizations/organization.model';
import { User } from '../../auth/user.model';
import { CustomerOrg } from '../../customer-portal/customer-org/customerOrg.model';
import { ServiceTicket } from '../../service-desk/models/serviceTicket.model';
import { MonitorApp } from '../../monitor/monitor.models';
import { Asset } from '../models/asset.model';
import { createTicket, listTickets, updateTicket } from '../../service-desk/tickets.service';
import { createCi, listTypes } from './cmdb.service';
import { attachMonitorSignal, frequentFlyers, itemTickets, raiseMajorIncident } from './cmdbTickets';
import { CmdbCiEvent } from './cmdb.models';

jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let ws = '';
let orgOid: mongoose.Types.ObjectId;
let userId = '';

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  const org = await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() });
  orgOid = org._id as mongoose.Types.ObjectId;
  ws = String(org._id);
  const u = await User.create({ email: 'lia@example.com', name: 'Lia', password: 'Passw0rd!x', mustChangePassword: false });
  userId = String(u._id);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

async function server(name: string, extra: Record<string, unknown> = {}) {
  const types = await listTypes(ws);
  const typeId = String((types as Array<{ _id: unknown; key: string }>).find((t) => t.key === 'server')!._id);
  return createCi(ws, { name, typeId, hostname: name, ...extra }, userId);
}

describe('configuration items on tickets and Monitor (AUT-208)', () => {
  it('keeps affected items on tickets and finds every ticket for a laptop', async () => {
    const laptop = await Asset.create({ taskflowOrganizationId: orgOid, assetTag: 'AST-0012', name: 'Lia laptop', assignedUserId: userId, status: 'assigned' });
    const web = await server('web-01');
    const t1 = await createTicket(ws, { subject: 'Laptop fan loud', affectedAssetIds: [String(laptop._id)] }, userId);
    await createTicket(ws, { subject: 'Laptop slow', affectedAssetIds: [String(laptop._id)] }, userId);
    await createTicket(ws, { subject: 'Other', }, userId);
    expect((await listTickets(ws, { affectedAssetId: String(laptop._id) })).map((t) => t.subject).sort()).toEqual(['Laptop fan loud', 'Laptop slow']);
    await expect(createTicket(ws, { subject: 'x', affectedCiIds: [String(new mongoose.Types.ObjectId())] }, userId)).rejects.toThrow('not in this workspace');

    await updateTicket(String(t1._id), ws, { affectedCiIds: [String(web._id)] });
    expect((await CmdbCiEvent.find({ ciId: web._id, kind: 'ticket' }).lean()).length).toBe(1);
    const flyers = await frequentFlyers(orgOid);
    expect(flyers[0]).toEqual(expect.objectContaining({ kind: 'asset', name: 'AST-0012 · Lia laptop', tickets: 2 }));
  });

  it('opens one incident on web-01 from repeated uptime failures, then groups customer tickets under it', async () => {
    const app = await MonitorApp.create({ taskflowOrganizationId: orgOid, projectId: new mongoose.Types.ObjectId(), environmentId: new mongoose.Types.ObjectId(), name: 'portal', keyPrefix: 'k', keyHash: 'h1' });
    const northwind = await CustomerOrg.create({ taskflowOrganizationId: orgOid, name: 'Northwind', slug: 'northwind', contactEmail: 'it@northwind.test', createdBy: new mongoose.Types.ObjectId() });
    const web = await server('web-01', { monitorAppIds: [String(app._id)], autoIncident: true, customerOrgIds: [String(northwind._id)] });

    const signal = { orgId: ws, appId: String(app._id), kind: 'uptime', key: 'uptime:1', summary: 'Uptime check failed: https://portal 503' };
    expect(await attachMonitorSignal(signal)).toBe(1);
    // The same signal again within 10 minutes is not repeated.
    expect(await attachMonitorSignal(signal)).toBe(0);
    await attachMonitorSignal({ ...signal, summary: 'Uptime check failed: https://portal timeout' });
    const incidents = await ServiceTicket.find({ isIncident: true }).lean();
    expect(incidents).toHaveLength(1);
    expect(incidents[0].affectedCiIds?.map(String)).toEqual([String(web._id)]);
    expect(incidents[0].comments.map((c) => c.body)).toEqual(['Uptime check failed: https://portal timeout']);

    const c1 = await createTicket(ws, { subject: 'Portal down', customerOrgId: String(northwind._id), affectedCiIds: [String(web._id)] }, userId);
    const c2 = await createTicket(ws, { subject: 'Cannot log in', customerOrgId: String(northwind._id) }, userId);
    const res = await raiseMajorIncident(ws, String(web._id), { ticketIds: [String(c1._id), String(c2._id)], message: 'We are fixing an outage.' }, { id: userId, name: 'Lia' });
    expect(res).toEqual(expect.objectContaining({ incidentId: String(incidents[0]._id), grouped: 2, notified: 2, affectedCustomers: ['Northwind'] }));
    const grouped = await ServiceTicket.find({ parentTicketId: incidents[0]._id }).lean();
    expect(grouped.map((g) => g.subject).sort()).toEqual(['Cannot log in', 'Portal down']);
    expect(grouped.every((g) => g.comments.some((c) => c.body === 'We are fixing an outage.' && !c.internal))).toBe(true);

    await ServiceTicket.updateOne({ _id: incidents[0]._id }, { $set: { status: 'resolved', resolvedAt: new Date(new Date(incidents[0].createdAt).getTime() + 2 * 60 * 60 * 1000) } });
    const info = await itemTickets(ws, { ciId: String(web._id) });
    expect(info.reliability).toEqual(expect.objectContaining({ incidents: 1, resolved: 1, mttrHours: 2 }));
  });
});
