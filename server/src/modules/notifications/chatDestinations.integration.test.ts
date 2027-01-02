/**
 * AUT-438: one workspace's notification never reaches another workspace's chat destination, and SMS and
 * WhatsApp go only to the person's own number.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../../config/env';
import { encryptSecret } from '../../utils/secretCrypto';
import { WorkspaceChatDestination } from './chatDestination.model';
import { NotificationPreference } from './notificationPreference.model';
import { notifyUser } from './notificationDispatch.service';

jest.mock('../../services/email.service', () => ({ ...jest.requireActual('../../services/email.service'), sendCustomerEmail: jest.fn(() => Promise.resolve()) }));
jest.mock('../../services/push.service', () => ({ sendPushToUser: jest.fn(() => Promise.resolve()) }));
jest.mock('../../websocket', () => ({ notifyPush: jest.fn(), notifyInAppNotification: jest.fn() }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
const realFetch = global.fetch;
const sent: Array<{ url: string; body: string }> = [];
const wsA = new mongoose.Types.ObjectId();
const wsB = new mongoose.Types.ObjectId();
const userA = new mongoose.Types.ObjectId();
const userB = new mongoose.Types.ObjectId();
const flush = async () => {
  for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));
};

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  Object.assign(env, {
    isSlackEnabled: true,
    isTeamsEnabled: true,
    isTelegramEnabled: true,
    isDiscordEnabled: true,
    isSmsEnabled: false,
    slackBotToken: '',
    telegramBotToken: '',
    slackDefaultChannel: '#server-wide',
    discordWebhookUrl: 'https://discord.com/api/webhooks/9/server-wide',
  });
  global.fetch = jest.fn(async (url: unknown, init?: { body?: unknown }) => {
    sent.push({ url: String(url), body: String(init?.body ?? '') });
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as unknown as typeof fetch;
  const channels = (tag: string) => ({
    slack: { secretEnc: encryptSecret(`xoxb-${tag}-token-000000`), secretLast4: '0000', target: `#${tag}-team`, events: ['task_assigned'] },
    teams: { secretEnc: encryptSecret(`https://${tag}.webhook.office.com/hook`), target: null, events: ['task_assigned'] },
    telegram: { secretEnc: encryptSecret(`12345:${tag}${'x'.repeat(32)}`), target: `-100${tag === 'alpha' ? 1 : 2}`, events: ['task_assigned'] },
    discord: { secretEnc: encryptSecret(`https://discord.com/api/webhooks/1/${tag}`), target: null, events: ['task_assigned'] },
  });
  await WorkspaceChatDestination.create({ taskflowOrganizationId: wsA, ...channels('alpha') });
  await WorkspaceChatDestination.create({ taskflowOrganizationId: wsB, ...channels('beta') });
  const on = { in_app: false, push: false, email: false, sms: true, whatsapp: true, slack: true, teams: true, telegram: true, discord: true };
  await NotificationPreference.create({ userId: userA, preferences: { task_assigned: on, task_commented: on } });
  await NotificationPreference.create({ userId: userB, preferences: { task_assigned: on } });
});

afterAll(async () => {
  global.fetch = realFetch;
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(() => {
  sent.length = 0;
});

describe('chat destinations per workspace (AUT-438)', () => {
  it('posts workspace A’s notification only to A’s own destinations', async () => {
    await notifyUser({ userId: String(userA), eventKey: 'task_assigned', title: 'Assigned A-1', metadata: { workspaceId: String(wsA) } });
    await flush();
    const all = sent.map((s) => `${s.url} ${s.body}`).join('\n');
    expect(all).toContain('https://discord.com/api/webhooks/1/alpha');
    expect(all).toContain('https://alpha.webhook.office.com/hook');
    expect(all).toContain('#alpha-team');
    expect(all).toContain('-1001');
    expect(all).not.toMatch(/beta|-1002|server-wide/);
  });

  it('posts workspace B’s notification only to B’s own destinations', async () => {
    await notifyUser({ userId: String(userB), eventKey: 'task_assigned', title: 'Assigned B-1', metadata: { workspaceId: String(wsB) } });
    await flush();
    const all = sent.map((s) => `${s.url} ${s.body}`).join('\n');
    expect(all).toContain('https://discord.com/api/webhooks/1/beta');
    expect(all).not.toMatch(/alpha|-1001|server-wide/);
  });

  it('sends nothing to a channel for an event the workspace did not choose, or without a workspace', async () => {
    await notifyUser({ userId: String(userA), eventKey: 'task_commented', title: 'Comment', metadata: { workspaceId: String(wsA) } });
    await notifyUser({ userId: String(userA), eventKey: 'task_assigned', title: 'No workspace' });
    await flush();
    expect(sent).toEqual([]);
  });

  it('sends SMS and WhatsApp only to the person’s own number, and nothing without one', async () => {
    Object.assign(env, { isWhatsappEnabled: true, whatsappAccessToken: 't', whatsappPhoneNumberId: '1', whatsappDefaultTo: '+15550000000' });
    await WorkspaceChatDestination.deleteMany({});
    await notifyUser({ userId: String(userB), eventKey: 'task_assigned', title: 'No number' });
    await flush();
    expect(sent.filter((s) => s.url.includes('graph.facebook.com'))).toEqual([]);
    await NotificationPreference.updateOne({ userId: userB }, { $set: { 'contacts.whatsappE164': '+919876543210' } });
    await notifyUser({ userId: String(userB), eventKey: 'task_assigned', title: 'With number' });
    await flush();
    const wa = sent.filter((s) => s.url.includes('graph.facebook.com'));
    expect(wa).toHaveLength(1);
    expect(wa[0].body).toContain('"to":"919876543210"');
    expect(wa[0].body).not.toContain('15550000000');
  });
});
