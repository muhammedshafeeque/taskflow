import { env } from '../../config/env';
import type { ChatTarget } from '../../modules/notifications/chatDestinations.service';

export type ThirdPartyPayload = {
  title: string;
  body?: string;
  url?: string;
  eventKey: string;
  userId: string;
  metadata?: Record<string, unknown>;
};


async function postJson(url: string, body: unknown): Promise<void> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

async function postJsonWithHeaders(url: string, body: unknown, headers: Record<string, string>): Promise<void> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

async function postForm(url: string, body: URLSearchParams): Promise<void> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

function messageText(payload: ThirdPartyPayload): string {
  return `${payload.title}\n${payload.body ?? ''}${payload.url ? `\n${payload.url}` : ''}`.trim();
}

/**
 * Sends one chat message to one destination (AUT-438). The destination comes from chatTargets(): the person's
 * own Slack member id or Telegram chat, or a channel their workspace connected for this event. There is no
 * server-wide destination any more.
 */
export async function sendChatMessage(target: ChatTarget, payload: ThirdPartyPayload): Promise<void> {
  const text = messageText(payload);
  if (target.provider === 'slack') {
    const res = await fetch('https://slack.com/api/chat.postMessage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8', Authorization: `Bearer ${target.token}` },
      body: JSON.stringify({ channel: target.channel, text }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    // Slack answers 200 with ok: false for a wrong channel or token.
    const json = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
    if (json.ok === false) throw new Error(`Slack: ${json.error ?? 'not sent'}`);
    return;
  }
  if (target.provider === 'telegram') {
    await postJson(`https://api.telegram.org/bot${encodeURIComponent(target.token)}/sendMessage`, {
      chat_id: target.chatId,
      text,
      disable_web_page_preview: false,
    });
    return;
  }
  if (target.provider === 'teams') {
    await postJson(target.webhookUrl, { title: payload.title, text: `${payload.body ?? ''}${payload.url ? `\n${payload.url}` : ''}`, eventKey: payload.eventKey });
    return;
  }
  await postJson(target.webhookUrl, { content: text });
}

/** Numbers are stored in international form (+919876543210); each SMS provider takes its own form of it. */
export function smsNumberFor(provider: string, e164: string): string {
  if (provider === 'twilio') return e164;
  if (provider === 'fast2sms') return e164.startsWith('+91') ? e164.slice(3) : e164.replace(/^\+/, '');
  return e164.replace(/^\+/, '');
}

/** `to` is the person's own number in international form (AUT-438). */
export async function sendSmsNotification(toE164: string, message: string): Promise<void> {
  if (!env.isSmsEnabled || !toE164) return;
  const to = smsNumberFor(env.smsProvider, toE164);
  if (env.smsProvider === 'twilio' && env.twilioAccountSid && env.twilioAuthToken && env.twilioFromNumber) {
    const url = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(env.twilioAccountSid)}/Messages.json`;
    const auth = Buffer.from(`${env.twilioAccountSid}:${env.twilioAuthToken}`).toString('base64');
    const body = new URLSearchParams({ To: to, From: env.twilioFromNumber, Body: message });
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
    });
    if (!res.ok) throw new Error(`SMS twilio failed HTTP ${res.status}`);
    return;
  }
  if (env.smsProvider === 'fast2sms' && env.fast2smsApiKey) {
    await postJsonWithHeaders(
      'https://www.fast2sms.com/dev/bulkV2',
      { route: env.fast2smsRoute || 'q', message, numbers: to },
      { authorization: env.fast2smsApiKey }
    );
    return;
  }
  if (env.smsProvider === 'whatstosms' && env.whatstosmsApiKey && env.whatstosmsSenderId) {
    const body = new URLSearchParams({
      apiKey: env.whatstosmsApiKey,
      sender: env.whatstosmsSenderId,
      numbers: to,
      message,
    });
    await postForm('https://www.whatstosms.com/api/v1/send', body);
  }
}

/** `toE164` is the person's own WhatsApp number in international form (AUT-438). */
export async function sendWhatsappNotification(toE164: string, message: string): Promise<void> {
  if (!env.isWhatsappEnabled || !env.whatsappAccessToken || !env.whatsappPhoneNumberId || !toE164) return;
  const to = toE164.replace(/^\+/, '');
  const url = `https://graph.facebook.com/v20.0/${encodeURIComponent(env.whatsappPhoneNumberId)}/messages`;
  await postJsonWithHeaders(
    url,
    {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'text',
      text: { preview_url: true, body: message },
    },
    { Authorization: `Bearer ${env.whatsappAccessToken}` }
  );
}
