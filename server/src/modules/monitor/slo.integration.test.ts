import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { MonitorOutage, MonitorProject, MonitorUptimeCheck, MonitorUptimeDaily, MonitorUptimeSample } from './monitor.models';
import { Project } from '../projects/project.model';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { clientUptimeReport, createSlo, dayKey, listSlos, recordUptimeResult, rollupDaily, sloBreachesForAccount, uptimeHistory } from './slo.service';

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

const DAY = 24 * 60 * 60 * 1000;

async function setup() {
  const org = new mongoose.Types.ObjectId();
  const user = new mongoose.Types.ObjectId();
  const account = await CrmAccount.create({ taskflowOrganizationId: org, name: 'Northwind', createdBy: user });
  const project = await Project.create({ name: 'Shop', key: 'SHOP', lead: user, taskflowOrganizationId: org, crmAccountId: account._id });
  const mp = await MonitorProject.create({ taskflowOrganizationId: org, name: 'Shop', key: 'SHOP', sourceProjectId: project._id });
  const check = await MonitorUptimeCheck.create({ taskflowOrganizationId: org, projectId: mp._id, name: 'Shop home', url: 'https://example.com', intervalMinutes: 5 });
  return { org, ws: String(org), account, mp, check };
}

describe('SLOs and long-term uptime (AUT-431)', () => {
  it('keeps outages from the first failure to the next pass', async () => {
    const { org, mp, check } = await setup();
    const c = { _id: check._id, taskflowOrganizationId: org, projectId: mp._id };
    await recordUptimeResult(c, false, 'HTTP 502', new Date('2027-01-05T10:00:00Z'));
    await recordUptimeResult(c, false, 'timeout', new Date('2027-01-05T10:05:00Z'));
    await recordUptimeResult(c, true, undefined, new Date('2027-01-05T10:10:00Z'));
    const rows = await MonitorOutage.find({ checkId: check._id }).lean();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ failedChecks: 2, lastError: 'timeout' });
    expect(rows[0].endedAt?.toISOString()).toBe('2027-01-05T10:10:00.000Z');
  });

  it('rolls samples into daily rows, then reports uptime, SLOs and breaches for the client', async () => {
    const { org, ws, account, mp, check } = await setup();
    const now = new Date();
    const past = new Date(`${dayKey(now.getTime() - 3 * DAY, 'UTC')}T12:00:00Z`);
    const sample = (ok: boolean, at: Date) => ({ taskflowOrganizationId: org, projectId: mp._id, checkId: check._id, ok, timestamp: at, latencyMs: 100 });
    await MonitorUptimeSample.insertMany([sample(true, past), sample(true, new Date(past.getTime() + 60_000)), sample(false, new Date(past.getTime() + 120_000)), sample(true, new Date(past.getTime() + 180_000))]);
    await rollupDaily(now, true);
    const day = dayKey(past, 'UTC');
    const row = await MonitorUptimeDaily.findOne({ checkId: check._id, day }).lean();
    expect(row).toMatchObject({ up: 3, total: 4, downMinutes: 5, final: true });

    // A final day is not written again, even if samples change.
    await MonitorUptimeSample.deleteMany({});
    await rollupDaily(now, true);
    expect(await MonitorUptimeDaily.findOne({ checkId: check._id, day }).lean()).toMatchObject({ up: 3, total: 4 });

    const month = day.slice(0, 7);
    await createSlo(ws, String(mp._id), { kind: 'uptime', checkId: String(check._id) });
    const list = await listSlos(ws, String(mp._id), month);
    expect(list.slos[0]).toMatchObject({ objective: '99.9% uptime', value: 75, met: false, downMinutes: 5 });

    const history = await uptimeHistory(ws, String(mp._id), {});
    expect(history.days.find((d) => d.day === day)).toMatchObject({ uptimePercent: 75, downMinutes: 5 });

    await MonitorOutage.create({ taskflowOrganizationId: org, projectId: mp._id, checkId: check._id, startedAt: new Date(past.getTime() + 120_000), endedAt: new Date(past.getTime() + 180_000) });
    const report = await clientUptimeReport(ws, String(account._id), month);
    expect(report).toMatchObject({ client: { name: 'Northwind' }, uptimePercent: 75, downMinutes: 5, incidentCount: 1 });
    expect(report.checks[0]).toMatchObject({ name: 'Shop home', incidents: 1 });
    expect(report.breachedSlos).toHaveLength(1);

    const breaches = await sloBreachesForAccount(org, account._id, month);
    expect(breaches).toEqual([expect.objectContaining({ objective: '99.9% uptime', value: 75, project: 'Shop' })]);
  });
});
