import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { MonitorApp, MonitorAuthEvent, MonitorHttpCall, MonitorProject, MonitorSecurityFlag } from './monitor.models';
import { deniedBurstMatch, failedLoginsMatch, noteDeniedCall, recordAuthEvent, securityOverview, setFlagStatus } from './security.service';

jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

async function setup() {
  const org = new mongoose.Types.ObjectId();
  const mp = await MonitorProject.create({ taskflowOrganizationId: org, name: 'Shop', key: 'SHOP' });
  const envId = new mongoose.Types.ObjectId();
  const app = await MonitorApp.create({ taskflowOrganizationId: org, projectId: mp._id, environmentId: envId, name: 'API', kind: 'server', keyHash: 'h1', keyPrefix: 'mk_1' });
  const keyed = { _id: app._id, taskflowOrganizationId: org, projectId: mp._id, environmentId: envId };
  return { org, ws: String(org), mp, app, keyed };
}

describe('security monitoring (AUT-434)', () => {
  it('flags repeated failed logins per user and per IP', async () => {
    const { ws, mp, keyed } = await setup();
    for (let i = 0; i < 5; i++) await recordAuthEvent(keyed, { event: 'login_failure', userId: 'asha@example.com', ip: '203.0.113.9' });
    const flags = await MonitorSecurityFlag.find({ projectId: mp._id }).lean();
    expect(flags.map((f) => f.kind)).toEqual(['failed_logins_user']);
    expect(flags[0].count).toBe(5);
    for (let i = 0; i < 5; i++) await recordAuthEvent(keyed, { event: 'login_failure', userId: `user${i}`, ip: '203.0.113.9' });
    const kinds = (await MonitorSecurityFlag.find({ projectId: mp._id }).lean()).map((f) => f.kind).sort();
    expect(kinds).toEqual(['failed_logins_ip', 'failed_logins_user']);
    expect(await failedLoginsMatch({ per: 'ip', minCount: 10, windowMinutes: 10 }, { appId: String(keyed._id), fields: { authEvent: 'login_failure', ip: '203.0.113.9' } })).toBe(true);
    expect(await failedLoginsMatch({ per: 'user', minCount: 10 }, { appId: String(keyed._id), fields: { authEvent: 'login_failure', userId: 'asha@example.com' } })).toBe(false);

    const view = await securityOverview(ws, String(mp._id));
    expect(view.apps[0]).toMatchObject({ failedLogins: 10, openFlags: 2 });
    expect(view.topFailingIps[0]).toMatchObject({ ip: '203.0.113.9', failures: 10, users: 6 });
    await setFlagStatus(ws, String(mp._id), view.flags[0]._id, 'dismissed');
    expect((await securityOverview(ws, String(mp._id))).apps[0].openFlags).toBe(1);
  });

  it('flags a sign-in from a new country for a user seen before', async () => {
    const { mp, keyed } = await setup();
    await recordAuthEvent(keyed, { event: 'login_success', userId: 'u1', ip: '203.0.113.9', country: 'in' });
    await recordAuthEvent(keyed, { event: 'login_success', userId: 'u1', ip: '203.0.113.50', country: 'IN' });
    expect(await MonitorSecurityFlag.countDocuments({ projectId: mp._id })).toBe(0);
    await recordAuthEvent(keyed, { event: 'login_success', userId: 'u1', ip: '198.51.100.1', country: 'US' });
    const flag = await MonitorSecurityFlag.findOne({ projectId: mp._id }).lean();
    expect(flag).toMatchObject({ kind: 'new_country', userId: 'u1', country: 'US' });
    expect(await MonitorAuthEvent.countDocuments({ appId: keyed._id })).toBe(3);
  });

  it('flags a burst of 401 and 403 from one IP', async () => {
    const { org, mp, keyed } = await setup();
    const base = { taskflowOrganizationId: org, projectId: mp._id, environmentId: keyed.environmentId, appId: keyed._id, url: '/api/login', direction: 'in', ip: '192.0.2.5' };
    await MonitorHttpCall.insertMany(Array.from({ length: 30 }, (_, i) => ({ ...base, status: i % 2 ? 401 : 403 })));
    await noteDeniedCall(keyed, { ip: '192.0.2.5', status: 401, direction: 'in' });
    expect(await MonitorSecurityFlag.findOne({ projectId: mp._id }).lean()).toMatchObject({ kind: 'http_denied_burst', count: 30 });
    const ctx = { appId: String(keyed._id), fields: { ip: '192.0.2.5', direction: 'in', status: '401' } };
    expect(await deniedBurstMatch({ minCount: 30, windowMinutes: 5 }, ctx)).toBe(true);
    expect(await deniedBurstMatch({ minCount: 31 }, ctx)).toBe(false);
    expect(await deniedBurstMatch({}, { ...ctx, fields: { ...ctx.fields, status: '500' } })).toBe(false);
  });
});
