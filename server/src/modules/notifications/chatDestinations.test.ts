/** AUT-438: chat, SMS and WhatsApp notifications reach only the person or their own workspace's channel. */
import { chatTargets, checkWebhookUrl, firstChannelPost, type WorkspaceChat } from './chatDestinations.service';
import { smsNumberFor } from '../../services/notifications/thirdPartyNotifier';

const A: WorkspaceChat = {
  workspaceId: 'a'.repeat(24),
  slack: { token: 'xoxb-aaa', channel: '#team-a', events: ['task_assigned'] },
  teams: { webhookUrl: 'https://a.webhook.office.com/x', events: ['task_assigned'] },
  telegram: { token: '111:aaa', chatId: '-100111', events: ['task_assigned'] },
  discord: { webhookUrl: 'https://discord.com/api/webhooks/1/a', events: ['task_assigned'] },
};

describe('chatTargets (AUT-438)', () => {
  it('sends nothing without the person’s own id or a workspace channel: no server-wide destination', () => {
    for (const provider of ['slack', 'teams', 'telegram', 'discord'] as const) {
      expect(chatTargets({ provider, eventKey: 'task_assigned', contacts: {}, workspace: null, server: { slackBotToken: 'xoxb-server', telegramBotToken: '9:server' } })).toEqual([]);
    }
  });

  it('sends a direct message to the person’s own Slack member id and Telegram chat', () => {
    const server = { slackBotToken: 'xoxb-server', telegramBotToken: '9:server' };
    expect(chatTargets({ provider: 'slack', eventKey: 'task_assigned', contacts: { slackUserId: 'U0123456' }, server })).toEqual([
      { provider: 'slack', scope: 'person', token: 'xoxb-server', channel: 'U0123456' },
    ]);
    expect(chatTargets({ provider: 'telegram', eventKey: 'task_assigned', contacts: { telegramChatId: '555' }, server })).toEqual([
      { provider: 'telegram', scope: 'person', token: '9:server', chatId: '555' },
    ]);
  });

  it('uses the workspace’s own bot for a direct message when it has one', () => {
    const [dm] = chatTargets({ provider: 'slack', eventKey: 'task_status_changed', contacts: { slackUserId: 'U0123456' }, workspace: A, server: { slackBotToken: 'xoxb-server' } });
    expect(dm).toEqual({ provider: 'slack', scope: 'person', token: 'xoxb-aaa', channel: 'U0123456' });
  });

  it('posts to the workspace’s channel only for the events it chose', () => {
    expect(chatTargets({ provider: 'discord', eventKey: 'task_assigned', workspace: A })).toEqual([{ provider: 'discord', scope: 'workspace', webhookUrl: A.discord!.webhookUrl }]);
    expect(chatTargets({ provider: 'discord', eventKey: 'task_commented', workspace: A })).toEqual([]);
    expect(chatTargets({ provider: 'teams', eventKey: 'task_commented', workspace: A })).toEqual([]);
  });

  it('never uses another workspace’s destinations', () => {
    const B: WorkspaceChat = { workspaceId: 'b'.repeat(24) };
    for (const provider of ['slack', 'teams', 'telegram', 'discord'] as const) {
      const targets = chatTargets({ provider, eventKey: 'task_assigned', contacts: {}, workspace: B, server: {} });
      expect(JSON.stringify(targets)).not.toMatch(/aaa|team-a|-100111|webhooks\/1\/a|a\.webhook/);
      expect(targets).toEqual([]);
    }
  });

  it('posts a message sent to several people to the workspace channel once', () => {
    const key = `k-${Math.random()}`;
    expect(firstChannelPost(key, 1000)).toBe(true);
    expect(firstChannelPost(key, 2000)).toBe(false);
    expect(firstChannelPost(key, 70_000)).toBe(true);
  });
});

describe('webhook addresses (AUT-438)', () => {
  it('accepts Teams and Discord webhooks', () => {
    expect(checkWebhookUrl('teams', 'https://acme.webhook.office.com/webhookb2/x')).toMatch(/^https:\/\/acme\.webhook\.office\.com\//);
    expect(checkWebhookUrl('discord', 'https://discord.com/api/webhooks/1/abc')).toBe('https://discord.com/api/webhooks/1/abc');
  });

  it('refuses other addresses, so a webhook field can’t reach the server’s own network', () => {
    for (const bad of ['http://acme.webhook.office.com/x', 'https://127.0.0.1/x', 'https://evil.test/webhook.office.com', 'https://acme.webhook.office.com:8443/x', 'not a url']) {
      expect(() => checkWebhookUrl('teams', bad)).toThrow();
    }
    for (const bad of ['https://discord.com/channels/1', 'https://discord.com.evil.test/api/webhooks/1/x', 'https://169.254.169.254/api/webhooks/1']) {
      expect(() => checkWebhookUrl('discord', bad)).toThrow();
    }
  });
});

describe('SMS numbers (AUT-438)', () => {
  it('gives each provider the person’s number in its own form', () => {
    expect(smsNumberFor('twilio', '+919876543210')).toBe('+919876543210');
    expect(smsNumberFor('fast2sms', '+919876543210')).toBe('9876543210');
    expect(smsNumberFor('whatstosms', '+919876543210')).toBe('919876543210');
  });
});
