import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { MonitorAppSession, MonitorErrorEvent, MonitorProject } from './monitor.models';
import { markSessionCrashed, mobileHealth, recordSession } from './mobile.service';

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

describe('crash-free sessions and users (AUT-432)', () => {
  it('counts sessions and users per release and splits top crashes by device and OS', async () => {
    const org = new mongoose.Types.ObjectId();
    const project = await MonitorProject.create({ taskflowOrganizationId: org, name: 'Super 20', key: 'S20' });
    const app = { _id: new mongoose.Types.ObjectId(), taskflowOrganizationId: org, projectId: project._id, environmentId: new mongoose.Types.ObjectId() };
    const device = { model: 'Pixel 7', os: 'android', osVersion: '14' };
    await recordSession(app, { sessionId: 's1', userId: 'anu', release: '1.2.0', device });
    await recordSession(app, { sessionId: 's2', userId: 'anu', release: '1.2.0', device });
    await recordSession(app, { sessionId: 's3', userId: 'ravi', release: '1.2.0', device });
    await recordSession(app, { sessionId: 's4', installId: 'dev-9', release: '1.1.0', device });
    await recordSession(app, { sessionId: 's1', userId: 'anu', release: '9.9.9' }); // a repeat changes nothing

    const at = new Date();
    await markSessionCrashed(app, { sessionId: 's2', userId: 'anu', release: '1.2.0', device }, 'crash', at);
    await MonitorErrorEvent.create({ taskflowOrganizationId: org, projectId: project._id, environmentId: app.environmentId, appId: app._id, fingerprint: 'fp1', type: 'TypeError', message: 'undefined is not a function', kind: 'crash', fatal: true, release: '1.2.0', device, sessionId: 's2', userId: 'anu', timestamp: at });
    // A crash whose session start never arrived still counts.
    await markSessionCrashed(app, { sessionId: 's5', userId: 'meera', release: '1.2.0', device: { model: 'iPhone 13', os: 'ios', osVersion: '17.2' } }, 'anr', at);

    expect(await MonitorAppSession.countDocuments()).toBe(5);
    const h = await mobileHealth(String(org), String(project._id), { range: '7d' });
    expect(h).toMatchObject({ sessions: 5, crashedSessions: 2, users: 4, crashedUsers: 2, crashFreeSessions: 60, crashFreeUsers: 50 });
    const r12 = h.releases.find((r) => r.release === '1.2.0');
    expect(r12).toMatchObject({ sessions: 4, crashedSessions: 2, users: 3, crashedUsers: 2 });
    expect(h.releases.find((r) => r.release === '1.1.0')).toMatchObject({ crashFreeSessions: 100 });
    expect(h.topCrashes[0]).toMatchObject({ fingerprint: 'fp1', count: 1, users: 1, devices: [{ label: 'Pixel 7', count: 1 }], osVersions: [{ label: 'android 14', count: 1 }] });
    expect(h.byOs).toEqual([{ label: 'android 14', count: 1 }]);
  });
});
