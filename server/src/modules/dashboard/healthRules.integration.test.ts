import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { RadarSettings } from '../radar/radar.models';
import { Project } from '../projects/project.model';
import { customerRules, getHealthSettings, HealthSettings, saveHealthSettings, saveProjectHealthRules, workspaceProjectRules } from './healthRules';

jest.mock('../auditLogs/logAudit', () => ({ logAudit: jest.fn() }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
const org = new mongoose.Types.ObjectId();
const userId = String(new mongoose.Types.ObjectId());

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

describe('health settings per workspace (AUT-243)', () => {
  it('starts from today’s numbers', async () => {
    expect(await workspaceProjectRules(org)).toEqual({ overdueSharePct: 25, noProgressDays: 14, lateMilestoneOffTrack: true, anyOverdueAtRisk: true });
    expect(await customerRules(org)).toEqual({ slaAtRiskHours: 4, renewalWarnDays: 30 });
  });

  it('stores only changes and reads the overdue share from the risk radar', async () => {
    await saveHealthSettings(String(org), userId, { projects: { noProgressDays: 21, anyOverdueAtRisk: true }, customers: { slaAtRiskHours: 8 } });
    const row = await HealthSettings.findOne({ taskflowOrganizationId: org }).lean();
    expect(row).toMatchObject({ projects: { noProgressDays: 21 }, customers: { slaAtRiskHours: 8 } });
    await RadarSettings.create({ taskflowOrganizationId: org, signals: { project_overdue_work: { params: { share: 40 } } } });
    const s = await getHealthSettings(String(org));
    expect(s.projects).toMatchObject({ overdueSharePct: 40, noProgressDays: 21 });
    expect(s.customers.slaAtRiskHours).toBe(8);
    await expect(saveHealthSettings(String(org), userId, { projects: { overdueSharePct: 10 } })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('a project override wins and can be taken back', async () => {
    await saveHealthSettings(String(org), userId, { projects: { noProgressDays: 21 } });
    const { insertedId } = await Project.collection.insertOne({ name: 'Support', key: 'SUP', taskflowOrganizationId: org });
    expect((await saveProjectHealthRules(String(insertedId), userId, { noProgressDays: 60, overdueSharePct: 50 })).noProgressDays).toBe(60);
    const after = await saveProjectHealthRules(String(insertedId), userId, { noProgressDays: null });
    expect(after).toMatchObject({ noProgressDays: 21, overdueSharePct: 50 });
  });
});
