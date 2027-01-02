/**
 * AUT-440: uptime runs that overlap, or run on two servers, give one sample per due check; checks run side by side
 * up to a limit, and a check's next run time moves before its request starts.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { MonitorUptimeCheck, MonitorUptimeSample } from './monitor.models';
import { claimCheck, runDueUptimeChecks } from './uptime.scheduler';

jest.mock('./expiry.service', () => ({ refreshExpiry: jest.fn().mockResolvedValue(undefined) }));
jest.mock('./onCall.service', () => ({ pageOnCall: jest.fn().mockResolvedValue(undefined) }));
jest.mock('./alert.service', () => ({ evaluateMonitorAlerts: jest.fn() }));
jest.mock('./slo.service', () => ({ recordUptimeResult: jest.fn().mockResolvedValue(undefined), rollupDaily: jest.fn().mockResolvedValue(undefined) }));
jest.mock('./incidents.service', () => ({ closeIncidents: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
const realFetch = global.fetch;
const org = new mongoose.Types.ObjectId();
const project = new mongoose.Types.ObjectId();
let inFlight = 0;
let maxInFlight = 0;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  global.fetch = jest.fn(async () => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 150));
    inFlight -= 1;
    return new Response('ok', { status: 200 });
  }) as unknown as typeof fetch;
});
afterAll(async () => {
  global.fetch = realFetch;
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  await MonitorUptimeCheck.deleteMany({});
  await MonitorUptimeSample.deleteMany({});
  maxInFlight = 0;
});

const dueChecks = (n: number) =>
  MonitorUptimeCheck.insertMany(
    Array.from({ length: n }, (_, i) => ({ taskflowOrganizationId: org, projectId: project, name: `Site ${i}`, url: `https://site${i}.example.com`, intervalMinutes: 5, nextRunAt: new Date(Date.now() - 1000) }))
  );

describe('uptime scheduler (AUT-440)', () => {
  it('gives one sample per due check when two runs overlap', async () => {
    await dueChecks(6);
    const [a, b] = await Promise.all([runDueUptimeChecks({ concurrency: 3 }), runDueUptimeChecks({ concurrency: 3 })]);
    expect(a + b).toBe(6);
    expect(await MonitorUptimeSample.countDocuments({})).toBe(6);
    const samples = await MonitorUptimeSample.aggregate([{ $group: { _id: '$checkId', n: { $sum: 1 } } }]);
    expect(samples.every((s) => s.n === 1)).toBe(true);
  });

  it('runs checks side by side, up to the limit', async () => {
    await dueChecks(8);
    await runDueUptimeChecks({ concurrency: 4 });
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(await MonitorUptimeSample.countDocuments({})).toBe(8);
  });

  it('moves the next run time when the check is claimed, and only once', async () => {
    const [check] = await dueChecks(1);
    const now = new Date();
    expect(await claimCheck(check, now)).toBe(true);
    expect(await claimCheck(check, now)).toBe(false);
    const after = await MonitorUptimeCheck.findById(check._id).lean();
    expect(new Date(after!.nextRunAt as Date).getTime()).toBe(now.getTime() + 5 * 60_000);
  });
});
