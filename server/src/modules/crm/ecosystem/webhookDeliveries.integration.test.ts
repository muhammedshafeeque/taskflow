/**
 * AUT-442: workspace webhook deliveries are recorded, retried with growing gaps from the database, can be resent
 * and tested, and a webhook that keeps failing is paused and its owner told.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { CrmWebhook } from '../models/crmWebhook.model';
import { CrmWebhookDelivery } from '../models/crmWebhookDelivery.model';
import {
  attemptDelivery,
  dispatchWebhook,
  listDeliveries,
  resendDelivery,
  retryDelayMs,
  runDueWebhookRetries,
  sendTestEvent,
  updateWebhook,
} from './ecosystem.service';
import { notifyUser } from '../../notifications/notificationDispatch.service';

jest.mock('../../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
const realFetch = global.fetch;
const org = new mongoose.Types.ObjectId();
const owner = new mongoose.Types.ObjectId();
let answers: number[] = [];

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  global.fetch = jest.fn(async () => {
    const status = answers.length ? answers.shift()! : 200;
    if (status === 0) throw new Error('connect ECONNREFUSED');
    return new Response(status >= 400 ? 'nope' : 'ok', { status });
  }) as unknown as typeof fetch;
});
afterAll(async () => {
  global.fetch = realFetch;
  delete process.env.WEBHOOK_PAUSE_AFTER_FAILURES;
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  jest.clearAllMocks();
  answers = [];
  await CrmWebhook.deleteMany({});
  await CrmWebhookDelivery.deleteMany({});
});

const makeHook = async (extra: Record<string, unknown> = {}) =>
  CrmWebhook.create({
    taskflowOrganizationId: org,
    name: 'ERP',
    url: 'https://hooks.example.com/atrium',
    events: ['deal.won'],
    secret: 'shh',
    enabled: true,
    createdBy: owner,
    ...extra,
  });

describe('webhook deliveries (AUT-442)', () => {
  it('records a successful delivery with its status and time', async () => {
    const hook = await makeHook();
    await dispatchWebhook(String(org), 'deal.won', { dealId: 'd1' });
    const [d] = await CrmWebhookDelivery.find({ webhookId: hook._id }).lean();
    expect(d).toMatchObject({ event: 'deal.won', status: 'succeeded', attempts: 1, lastStatusCode: 200, nextAttemptAt: null });
    expect(d.deliveredAt).toBeInstanceOf(Date);
    const init = (global.fetch as jest.Mock).mock.calls[0][1];
    expect(init.headers['X-Atrium-Event']).toBe('deal.won');
    expect(init.headers['X-Atrium-Delivery']).toBe(String(d._id));
    expect(init.headers['X-Atrium-Signature']).toMatch(/^[0-9a-f]{64}$/);
  });

  it('keeps a failed delivery and retries it later with the same body', async () => {
    const hook = await makeHook();
    answers = [503];
    await dispatchWebhook(String(org), 'deal.won', { dealId: 'd1' });
    let d = (await CrmWebhookDelivery.findOne({ webhookId: hook._id }).lean())!;
    expect(d).toMatchObject({ status: 'pending', attempts: 1, lastStatusCode: 503 });
    expect(d.lastError).toContain('HTTP 503');
    expect(d.nextAttemptAt!.getTime()).toBeGreaterThan(Date.now() + 50_000);

    // Nothing is due yet.
    expect(await runDueWebhookRetries(new Date())).toBe(0);
    // A minute later (or after a restart) the stored retry goes out.
    answers = [200];
    const later = new Date(d.nextAttemptAt!.getTime() + 1000);
    expect(await runDueWebhookRetries(later)).toBe(1);
    d = (await CrmWebhookDelivery.findById(d._id).lean())!;
    expect(d).toMatchObject({ status: 'succeeded', attempts: 2 });
    const calls = (global.fetch as jest.Mock).mock.calls;
    expect(calls[1][1].body).toBe(calls[0][1].body);
  });

  it('waits longer before each retry and gives up after the last', () => {
    expect(retryDelayMs(1)).toBe(60_000);
    expect(retryDelayMs(2)).toBe(5 * 60_000);
    expect(retryDelayMs(6)).toBe(720 * 60_000);
    expect(retryDelayMs(7)).toBeNull();
  });

  it('marks it failed once the retries run out', async () => {
    const hook = await makeHook();
    const d = await CrmWebhookDelivery.create({ taskflowOrganizationId: org, webhookId: hook._id, event: 'deal.won', body: '{}', attempts: 6, nextAttemptAt: new Date() });
    answers = [0];
    const out = await attemptDelivery(String(d._id));
    expect(out).toMatchObject({ status: 'failed', attempts: 7, nextAttemptAt: null, lastStatusCode: null });
    expect(out!.lastError).toContain('ECONNREFUSED');
  });

  it('never sends the same attempt twice when two runs overlap', async () => {
    const hook = await makeHook();
    const d = await CrmWebhookDelivery.create({ taskflowOrganizationId: org, webhookId: hook._id, event: 'deal.won', body: '{}', nextAttemptAt: new Date() });
    await Promise.all([attemptDelivery(String(d._id)), attemptDelivery(String(d._id)), runDueWebhookRetries()]);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('pauses a webhook that keeps failing, tells its owner once, and sends held events after resuming', async () => {
    process.env.WEBHOOK_PAUSE_AFTER_FAILURES = '2';
    const hook = await makeHook();
    answers = [500, 500];
    await dispatchWebhook(String(org), 'deal.won', { n: 1 });
    await dispatchWebhook(String(org), 'deal.won', { n: 2 });
    const paused = (await CrmWebhook.findById(hook._id).lean())!;
    expect(paused.enabled).toBe(false);
    expect(paused.autoPausedAt).toBeInstanceOf(Date);
    expect(notifyUser).toHaveBeenCalledTimes(1);
    expect((notifyUser as jest.Mock).mock.calls[0][0]).toMatchObject({ userId: String(owner), title: 'Webhook paused: ERP' });

    // While paused, new events are not sent, and due retries wait.
    await dispatchWebhook(String(org), 'deal.won', { n: 3 });
    expect(await CrmWebhookDelivery.countDocuments({ webhookId: hook._id })).toBe(2);
    const fetchesBefore = (global.fetch as jest.Mock).mock.calls.length;
    await runDueWebhookRetries(new Date(Date.now() + 2 * 60_000));
    expect((global.fetch as jest.Mock).mock.calls.length).toBe(fetchesBefore);

    // Resuming clears the count and the held deliveries go out on the next run.
    const resumed = await updateWebhook(String(hook._id), String(org), { enabled: true });
    expect(resumed).toMatchObject({ enabled: true, consecutiveFailures: 0 });
    expect(resumed).not.toHaveProperty('secret');
    answers = [200, 200];
    expect(await runDueWebhookRetries(new Date(Date.now() + 1000))).toBe(2);
    expect(await CrmWebhookDelivery.countDocuments({ webhookId: hook._id, status: 'succeeded' })).toBe(2);
    delete process.env.WEBHOOK_PAUSE_AFTER_FAILURES;
  });

  it('sends a test event and resends a delivery, even while paused, without retrying them', async () => {
    const hook = await makeHook({ enabled: false });
    answers = [404];
    const test = await sendTestEvent(String(hook._id), String(org), String(owner));
    expect(test).toMatchObject({ event: 'webhook.test', test: true, status: 'failed', lastStatusCode: 404 });
    expect(test).not.toHaveProperty('body');

    const old = await CrmWebhookDelivery.create({ taskflowOrganizationId: org, webhookId: hook._id, event: 'deal.won', body: '{"a":1}', status: 'failed' });
    const again = await resendDelivery(String(hook._id), String(old._id), String(org), String(owner));
    expect(again).toMatchObject({ event: 'deal.won', status: 'succeeded' });
    expect(String(again!.resentFrom)).toBe(String(old._id));
    expect((global.fetch as jest.Mock).mock.calls[1][1].body).toBe('{"a":1}');
  });

  it('edits a webhook and lists only its own workspace deliveries', async () => {
    const hook = await makeHook();
    const edited = await updateWebhook(String(hook._id), String(org), { name: 'Billing', events: ['invoice.paid', 'invoice.paid'], url: 'https://erp.example.com/in' });
    expect(edited).toMatchObject({ name: 'Billing', events: ['invoice.paid'], url: 'https://erp.example.com/in' });
    await expect(updateWebhook(String(hook._id), String(org), { url: 'http://127.0.0.1/x' })).rejects.toMatchObject({ statusCode: 400 });
    await expect(updateWebhook(String(hook._id), String(new mongoose.Types.ObjectId()), { name: 'x' })).rejects.toMatchObject({ statusCode: 404 });

    await CrmWebhookDelivery.create({ taskflowOrganizationId: org, webhookId: hook._id, event: 'invoice.paid', body: '{}', status: 'succeeded' });
    const list = await listDeliveries(String(hook._id), String(org), { status: 'succeeded' });
    expect(list).toHaveLength(1);
    expect(list[0]).not.toHaveProperty('body');
  });
});
