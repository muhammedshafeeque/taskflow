/**
 * AUT-441: a failed uptime check is tried again before it pages. A one-off failure doesn't page and counts as up;
 * a confirmed outage pages once and counts as down.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { MonitorUptimeCheck, MonitorUptimeSample } from './monitor.models';
import { attemptsToConfirm, runCheck } from './uptime.scheduler';
import { pageOnCall } from './onCall.service';
import { evaluateMonitorAlerts } from './alert.service';
import { recordUptimeResult } from './slo.service';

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
let answers: number[] = [];

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  global.fetch = jest.fn(async () => {
    const status = answers.length ? answers.shift()! : 200;
    if (status === 0) throw new Error('connect ECONNRESET');
    return new Response('x', { status });
  }) as unknown as typeof fetch;
});
afterAll(async () => {
  global.fetch = realFetch;
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  jest.clearAllMocks();
  await MonitorUptimeCheck.deleteMany({});
  await MonitorUptimeSample.deleteMany({});
});

const makeCheck = async (confirmAttempts?: number) =>
  (await MonitorUptimeCheck.create({ taskflowOrganizationId: org, projectId: project, name: 'Shop', url: 'https://shop.example.com', ...(confirmAttempts ? { confirmAttempts } : {}) })).toObject();

describe('uptime confirmation (AUT-441)', () => {
  it('defaults to 2 attempts and keeps the number between 1 and 5', () => {
    expect(attemptsToConfirm({})).toBe(2);
    expect(attemptsToConfirm({ confirmAttempts: 1 })).toBe(1);
    expect(attemptsToConfirm({ confirmAttempts: 9 })).toBe(5);
  });

  it('does not page on a one-off failure, and counts the check as up', async () => {
    const check = await makeCheck();
    answers = [0, 200];
    await runCheck(check, { retryDelayMs: 0 });
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(pageOnCall).not.toHaveBeenCalled();
    expect(evaluateMonitorAlerts).not.toHaveBeenCalled();
    const samples = await MonitorUptimeSample.find({ checkId: check._id }).lean();
    expect(samples).toHaveLength(1);
    expect(samples[0]).toMatchObject({ ok: true, status: 200, attempts: 2 });
    expect((recordUptimeResult as jest.Mock).mock.calls[0][1]).toBe(true);
  });

  it('pages once on a confirmed outage, and counts the check as down', async () => {
    const check = await makeCheck();
    answers = [503, 503];
    await runCheck(check, { retryDelayMs: 0 });
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(pageOnCall).toHaveBeenCalledTimes(1);
    const samples = await MonitorUptimeSample.find({ checkId: check._id }).lean();
    expect(samples).toHaveLength(1);
    expect(samples[0]).toMatchObject({ ok: false, status: 503, attempts: 2 });
    expect((recordUptimeResult as jest.Mock).mock.calls[0][1]).toBe(false);
  });

  it('uses the check’s own number of attempts', async () => {
    const check = await makeCheck(3);
    answers = [503, 503, 200];
    await runCheck(check, { retryDelayMs: 0 });
    expect(global.fetch).toHaveBeenCalledTimes(3);
    expect(pageOnCall).not.toHaveBeenCalled();
    const single = await makeCheck(1);
    answers = [503];
    await runCheck(single, { retryDelayMs: 0 });
    expect(pageOnCall).toHaveBeenCalledTimes(1);
  });
});
