import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { MonitorMaintenanceWindow, MonitorProject, MonitorUptimeCheck } from './monitor.models';
import { activeMaintenance, clearMaintenanceCache, createMaintenance, endMaintenance, handleEndedWindows, holdForMaintenance, maintenanceForChecks, maintenanceFromKey } from './maintenance.service';

jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  clearMaintenanceCache();
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

async function setup() {
  const org = new mongoose.Types.ObjectId();
  const mp = await MonitorProject.create({ taskflowOrganizationId: org, name: 'Shop', key: 'SHOP' });
  const env = new mongoose.Types.ObjectId();
  const check = await MonitorUptimeCheck.create({ taskflowOrganizationId: org, projectId: mp._id, environmentId: env, name: 'Shop home', url: 'https://example.com', intervalMinutes: 5, nextRunAt: new Date(Date.now() + 3600_000) });
  return { org, ws: String(org), mp, env, check };
}

describe('maintenance windows (AUT-433)', () => {
  it('holds alerts while open and counts them', async () => {
    const { ws, mp } = await setup();
    const w = await createMaintenance(ws, String(mp._id), { reason: 'DB upgrade', minutes: 30 });
    expect(w.state).toBe('active');
    expect(await holdForMaintenance(String(mp._id), { appId: 'x' })).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    expect((await MonitorMaintenanceWindow.findById(w._id).lean())?.heldAlerts).toBe(1);
    await endMaintenance(ws, String(mp._id), w._id);
    expect(await activeMaintenance(String(mp._id))).toBeNull();
  });

  it('opens a window from a deploy script and ends it, and re-runs checks when it ends', async () => {
    const { org, mp, env, check } = await setup();
    const app = { _id: new mongoose.Types.ObjectId(), taskflowOrganizationId: org, projectId: mp._id, environmentId: env };
    const r = await maintenanceFromKey(app, { minutes: 10, reason: 'Deploy v2' });
    expect(r).toMatchObject({ ok: true, scope: 'environment' });
    expect(await activeMaintenance(String(mp._id), { environmentId: String(env), checkId: String(check._id) })).not.toBeNull();
    expect(await activeMaintenance(String(mp._id), { environmentId: String(new mongoose.Types.ObjectId()) })).toBeNull();
    const ended = await maintenanceFromKey(app, { action: 'end' });
    expect(ended).toMatchObject({ ok: true, ended: 1 });
    const after = await MonitorUptimeCheck.findById(check._id).lean();
    expect(new Date(after!.nextRunAt as Date).getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('re-runs covered checks once after an occurrence ends', async () => {
    const { org, mp, check } = await setup();
    await MonitorMaintenanceWindow.create({ taskflowOrganizationId: org, projectId: mp._id, reason: 'Old', startsAt: new Date(Date.now() - 3600_000), endsAt: new Date(Date.now() - 60_000) });
    expect(await handleEndedWindows()).toBe(1);
    expect(await handleEndedWindows()).toBe(0);
    const after = await MonitorUptimeCheck.findById(check._id).lean();
    expect(new Date(after!.nextRunAt as Date).getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('shows open and coming windows on status pages, but not deploy windows unless asked', async () => {
    const { org, ws, mp, env, check } = await setup();
    await createMaintenance(ws, String(mp._id), { reason: 'Planned upgrade', startsAt: new Date(Date.now() + 86_400_000).toISOString(), minutes: 60 });
    await maintenanceFromKey({ _id: new mongoose.Types.ObjectId(), taskflowOrganizationId: org, projectId: mp._id, environmentId: env }, { minutes: 5 });
    const out = await maintenanceForChecks([{ _id: check._id, name: 'Shop', projectId: mp._id, environmentId: env }]);
    expect(out.items.map((i) => i.reason)).toEqual(['Planned upgrade']);
    expect(out.items[0]).toMatchObject({ active: false, components: ['Shop'] });
    expect(out.underMaintenance.size).toBe(0);
  });
});
