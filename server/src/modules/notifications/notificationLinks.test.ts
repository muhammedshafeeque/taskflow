/** AUT-400: links in messages read outside the app are full addresses; the in-app list keeps the path. */
jest.mock('../../config/links', () => ({ appLink: (p = '') => `https://work.example.com${p}` }));
jest.mock('../../services/email.service', () => ({ ...jest.requireActual('../../services/email.service'), sendCustomerEmail: jest.fn(() => Promise.resolve()) }));
jest.mock('../../services/push.service', () => ({ sendPushToUser: jest.fn(() => Promise.resolve()) }));
jest.mock('../../websocket', () => ({ notifyPush: jest.fn() }));
jest.mock('../../services/notifications/thirdPartyNotifier', () => ({
  sendChatMessage: jest.fn(() => Promise.resolve()),
  sendSmsNotification: jest.fn(() => Promise.resolve()),
  sendWhatsappNotification: jest.fn(() => Promise.resolve()),
}));
jest.mock('./chatDestinations.service', () => ({
  ...jest.requireActual('./chatDestinations.service'),
  getUserContacts: jest.fn(() => Promise.resolve({ phoneE164: '+911234567890', whatsappE164: '+911234567890', slackUserId: 'U0123456789' })),
  loadWorkspaceChat: jest.fn(() => Promise.resolve({ workspaceId: 'a'.repeat(24), discord: { webhookUrl: 'https://discord.com/api/webhooks/1/x', events: ['task_commented'] } })),
}));
jest.mock('./notifications.service', () => ({ createNotification: jest.fn(() => Promise.resolve()) }));
jest.mock('./notificationPreference.service', () => ({
  getOrCreateUserPreferences: jest.fn(() => Promise.resolve({})),
  isChannelEnabledForUser: jest.fn(() => true),
}));
jest.mock('../auth/user.model', () => ({ User: { findById: () => ({ select: () => ({ lean: () => Promise.resolve({ email: 'sam@example.test' }) }) }) } }));

import { sendCustomerEmail } from '../../services/email.service';
import { sendChatMessage, sendSmsNotification, sendWhatsappNotification } from '../../services/notifications/thirdPartyNotifier';
import { toAbsoluteAppUrl } from '../../utils/notificationUrl';
import { buildNotificationEmailHtml } from './notificationEmailTemplates';
import { notifyUser } from './notificationDispatch.service';
import { createNotification } from './notifications.service';

const hrefs = (html: string) => [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1].replace(/&amp;/g, '&'));
const base = (p: string) => `https://work.example.com${p}`;

describe('notification links (AUT-400)', () => {
  it('puts the app address in front of a path and keeps anything else', () => {
    expect(toAbsoluteAppUrl('/projects/p1/issues/S20-137', base)).toBe('https://work.example.com/projects/p1/issues/S20-137');
    expect(toAbsoluteAppUrl('https://other.test/x', base)).toBe('https://other.test/x');
    expect(toAbsoluteAppUrl('//cdn.test/x', base)).toBe('//cdn.test/x');
    expect(toAbsoluteAppUrl(undefined, base)).toBeUndefined();
  });

  it('gives the comment email, SMS, WhatsApp and chat apps a full link, and the in-app list the path', async () => {
    const path = '/projects/69abb2b48a68efc6e35558a8/issues/S20-137';
    await notifyUser({ userId: 'u1', eventKey: 'task_commented', title: 'New comment', body: 'Looks good', link: path, metadata: { workspaceId: 'a'.repeat(24) } });
    const full = `https://work.example.com${path}?ws=${'a'.repeat(24)}`;
    const html = (sendCustomerEmail as jest.Mock).mock.calls[0][2] as string;
    const links = hrefs(html).filter((h) => h.includes('/issues/'));
    expect(links).toHaveLength(2); // the button and the "or copy" link
    for (const h of links) expect(h).toBe(full);
    expect(html).toContain(`>${full.replace(/&/g, '&amp;')}</a>`);
    expect((sendSmsNotification as jest.Mock).mock.calls[0][1]).toContain(full);
    expect((sendWhatsappNotification as jest.Mock).mock.calls[0][1]).toContain(full);
    const chats = (sendChatMessage as jest.Mock).mock.calls;
    expect(chats.length).toBeGreaterThan(0);
    for (const call of chats) expect(call[1].url).toBe(full);
    expect((createNotification as jest.Mock).mock.calls[0][0].link).toBe(`${path}?ws=${'a'.repeat(24)}`);
  });

  it('makes every catalog email link absolute, even when given a path', () => {
    const html = buildNotificationEmailHtml('task_assigned', { title: 'Assigned', link: '/projects/p1/issues/APP-1' });
    const links = hrefs(html).filter((h) => h.includes('APP-1'));
    expect(links.length).toBeGreaterThan(0);
    for (const h of links) expect(h).toMatch(/^https:\/\/work\.example\.com\//);
  });
});
