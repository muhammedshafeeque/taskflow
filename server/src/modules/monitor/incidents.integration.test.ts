import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { MonitorAlertIncident, MonitorAlertRule } from './monitor.models';
import { closeIncidents, gate } from './incidents.service';
import type { AlertContext } from './alert.service';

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

describe('alert incidents (AUT-426)', () => {
  it('alerts once for a repeating error, holds the rest, and starts over once resolved', async () => {
    const org = new mongoose.Types.ObjectId();
    const projectId = new mongoose.Types.ObjectId();
    const rule = await MonitorAlertRule.create({ taskflowOrganizationId: org, projectId, name: 'Logs', trigger: 'log_level', recipients: ['a@b.co'] });
    const ctx: AlertContext = { kind: 'logs', orgId: String(org), projectId: String(projectId), appId: 'a', fields: { level: 'error', message: 'DB timeout 30s' } };
    const r = rule.toObject();
    const t0 = new Date();
    expect((await gate(r, ctx, t0)).action).toBe('fire');
    expect((await gate(r, { ...ctx, fields: { level: 'error', message: 'DB timeout 31s' } }, new Date(t0.getTime() + 60_000))).action).toBe('hold');
    expect((await gate(r, ctx, new Date(t0.getTime() + 2 * 60_000))).action).toBe('hold');
    const summary = await gate(r, ctx, new Date(t0.getTime() + 61 * 60_000));
    expect(summary).toMatchObject({ action: 'summary', held: 3 });
    expect((await MonitorAlertRule.findById(rule._id).lean())?.heldBackCount).toBe(2);
    const inc = await MonitorAlertIncident.findOne({ ruleId: rule._id }).lean();
    await closeIncidents(String(projectId), inc!.key);
    expect((await gate(r, ctx, new Date(t0.getTime() + 62 * 60_000))).action).toBe('fire');
  });
});
