import {
  canEditSettings,
  displayChatId,
  effectiveSettings,
  formatWhatsappAlert,
  normalizeChatId,
  recipientsForTrigger,
  DEFAULT_WHATSAPP_TRIGGERS,
} from './whatsappAlerts.service';
import { ruleChannels } from './alert.service';
import mongoose from 'mongoose';

const ALERT_MANAGE = 'taskflow.monitor.alert.manage';
const PROJECT_MANAGE = 'taskflow.monitor.project.manage';

describe('WhatsApp alert settings (AUT-421)', () => {
  it('turns phone numbers and chat ids into the chat ids the bot takes', () => {
    expect(normalizeChatId('+91 98765 43210')).toBe('919876543210@c.us');
    expect(normalizeChatId('(91) 98765-43210')).toBe('919876543210@c.us');
    expect(normalizeChatId('919876543210@c.us')).toBe('919876543210@c.us');
    expect(normalizeChatId('919876543210@s.whatsapp.net')).toBe('919876543210@c.us');
    expect(normalizeChatId('120363025@g.us')).toBe('120363025@g.us');
    expect(normalizeChatId('abc123@lid')).toBe('abc123@lid');
    expect(normalizeChatId('12345')).toBeNull();
    expect(normalizeChatId('not a number')).toBeNull();
    expect(normalizeChatId('abc@c.us')).toBeNull();
    expect(displayChatId('919876543210@c.us')).toBe('+919876543210');
    expect(displayChatId('120363025@g.us')).toBe('120363025@g.us');
  });

  it('uses the chosen defaults when nothing is saved', () => {
    const s = effectiveSettings(undefined);
    expect(s).toMatchObject({ enabled: false, editors: 'alert_managers', maxPerHourPerRecipient: 10, maxPerHourProject: 30, reportHeldBack: true });
    expect(s.defaultTriggers).toEqual(DEFAULT_WHATSAPP_TRIGGERS);
  });

  it('sends each trigger only to the chats that want it, and nothing while off', () => {
    const stored = {
      enabled: true,
      defaultTriggers: ['error_new', 'uptime_down'],
      recipients: [
        { label: 'Ops', chatId: 'a@g.us', triggers: [], enabled: true },
        { label: 'Lead', chatId: '919876543210@c.us', triggers: ['uptime_down'], enabled: true },
        { label: 'Off', chatId: '911111111111@c.us', triggers: [], enabled: false },
      ],
    };
    expect(recipientsForTrigger(stored, 'error_new')).toEqual(['a@g.us']);
    expect(recipientsForTrigger(stored, 'uptime_down')).toEqual(['a@g.us', '919876543210@c.us']);
    expect(recipientsForTrigger(stored, 'log_level')).toEqual([]);
    expect(recipientsForTrigger({ ...stored, enabled: false }, 'uptime_down')).toEqual([]);
  });

  it('lets alert managers edit by default, and narrows that when asked', () => {
    const me = new mongoose.Types.ObjectId();
    const alertManager = { id: String(me), permissions: [ALERT_MANAGE] };
    const projectManager = { id: 'x', permissions: [PROJECT_MANAGE] };
    const viewer = { id: 'y', permissions: ['taskflow.monitor.alert.read'] };
    expect(canEditSettings(undefined, alertManager)).toBe(true);
    expect(canEditSettings(undefined, viewer)).toBe(false);
    expect(canEditSettings({ editors: 'project_managers' }, alertManager)).toBe(false);
    expect(canEditSettings({ editors: 'project_managers' }, projectManager)).toBe(true);
    expect(canEditSettings({ editors: 'listed_users', editorUserIds: [] }, alertManager)).toBe(false);
    expect(canEditSettings({ editors: 'listed_users', editorUserIds: [me] }, alertManager)).toBe(true);
    expect(canEditSettings({ editors: 'listed_users', editorUserIds: [] }, projectManager)).toBe(true);
  });

  it('writes a short message with the project, trigger, summary, link and held-back count', () => {
    const text = formatWhatsappAlert({
      project: 'Super 20',
      trigger: 'uptime_down',
      summary: 'https://api.example.com is down (HTTP 502)',
      app: 'API',
      environment: 'Production',
      link: 'https://app.example.com/monitor/p1',
      heldBack: 3,
    });
    expect(text.split('\n')).toEqual([
      '🚨 Super 20 · Uptime down',
      'https://api.example.com is down (HTTP 502)',
      'API · Production',
      'https://app.example.com/monitor/p1',
      '(3 earlier alerts were held back by the hourly limit.)',
    ]);
  });

  it('keeps email on for older rules and WhatsApp off unless chosen', () => {
    expect(ruleChannels({})).toEqual({ email: true, whatsapp: false });
    expect(ruleChannels({ channels: { whatsapp: true } })).toEqual({ email: true, whatsapp: true });
    expect(ruleChannels({ channels: { email: false, whatsapp: true } })).toEqual({ email: false, whatsapp: true });
  });
});
