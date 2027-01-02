/**
 * Where a person's chat, SMS and WhatsApp notifications go (AUT-438).
 *
 * Before this, Slack, Teams, Telegram and Discord each had one destination in the server's environment, and
 * SMS and WhatsApp fell back to one default number, so everybody's personal notifications, from every
 * workspace, landed in the same place. Now:
 * - a personal notification goes to the person's own Slack member id or Telegram chat (a direct message from
 *   the bot), or to their own SMS or WhatsApp number; without one nothing is sent on that channel;
 * - a workspace can connect its own Slack bot and channel, Teams and Discord webhooks and Telegram bot and
 *   chat, and choose which events are posted there. Only that workspace's notifications go to them.
 */
import mongoose from 'mongoose';
import { env } from '../../config/env';
import { ApiError } from '../../utils/ApiError';
import { decryptSecret, encryptSecret } from '../../utils/secretCrypto';
import { isNotificationEventKey, type NotificationEventKey } from '../../shared/constants/notificationCatalog';
import { isWorkspaceAdmin } from '../organizations/workspaceStatus';
import { phoneE164 } from '../core/referenceData/phone';
import { companyCountry } from '../core/phoneFields.plugin';
import { NotificationPreference, type NotificationContacts } from './notificationPreference.model';
import { WorkspaceChatDestination, type IChatChannelConfig } from './chatDestination.model';

export type ChatProvider = 'slack' | 'teams' | 'telegram' | 'discord';
export const CHAT_PROVIDERS: ChatProvider[] = ['slack', 'teams', 'telegram', 'discord'];

/** One place a message goes. `scope` says whether it reaches only the person or the workspace's channel. */
export type ChatTarget =
  | { provider: 'slack'; scope: 'person' | 'workspace'; token: string; channel: string }
  | { provider: 'telegram'; scope: 'person' | 'workspace'; token: string; chatId: string }
  | { provider: 'teams'; scope: 'workspace'; webhookUrl: string }
  | { provider: 'discord'; scope: 'workspace'; webhookUrl: string };

/** A workspace's destinations with the secrets readable, as the sender needs them. */
export type WorkspaceChat = {
  workspaceId: string;
  slack?: { token?: string; channel?: string; events: string[] };
  teams?: { webhookUrl?: string; events: string[] };
  telegram?: { token?: string; chatId?: string; events: string[] };
  discord?: { webhookUrl?: string; events: string[] };
};

const chosen = (events: string[] | undefined, eventKey: string) => Boolean(events?.includes(eventKey));

/**
 * The places one person's notification for one provider goes. Pure, so tests can prove that a workspace's
 * destination is only ever used for that workspace's notifications and nothing falls back to a shared one.
 */
export function chatTargets(input: {
  provider: ChatProvider;
  eventKey: string;
  contacts?: NotificationContacts | null;
  /** The destinations of the workspace the notification belongs to, or null when it belongs to none. */
  workspace?: WorkspaceChat | null;
  /** The server's own bot tokens, used only for direct messages to the person. */
  server?: { slackBotToken?: string; telegramBotToken?: string };
}): ChatTarget[] {
  const { provider, eventKey, contacts, workspace, server } = input;
  const out: ChatTarget[] = [];
  if (provider === 'slack') {
    const token = workspace?.slack?.token || server?.slackBotToken || '';
    if (token && contacts?.slackUserId) out.push({ provider, scope: 'person', token, channel: contacts.slackUserId });
    const own = workspace?.slack;
    if (own?.token && own.channel && chosen(own.events, eventKey)) out.push({ provider, scope: 'workspace', token: own.token, channel: own.channel });
  } else if (provider === 'telegram') {
    const token = workspace?.telegram?.token || server?.telegramBotToken || '';
    if (token && contacts?.telegramChatId) out.push({ provider, scope: 'person', token, chatId: contacts.telegramChatId });
    const own = workspace?.telegram;
    if (own?.token && own.chatId && chosen(own.events, eventKey)) out.push({ provider, scope: 'workspace', token: own.token, chatId: own.chatId });
  } else if (provider === 'teams') {
    const own = workspace?.teams;
    if (own?.webhookUrl && chosen(own.events, eventKey)) out.push({ provider, scope: 'workspace', webhookUrl: own.webhookUrl });
  } else if (provider === 'discord') {
    const own = workspace?.discord;
    if (own?.webhookUrl && chosen(own.events, eventKey)) out.push({ provider, scope: 'workspace', webhookUrl: own.webhookUrl });
  }
  return out;
}

/** The server's bot tokens, when the server allows the provider, for direct messages only. */
export function serverChatTokens(): { slackBotToken?: string; telegramBotToken?: string } {
  return {
    slackBotToken: env.isSlackEnabled ? env.slackBotToken || undefined : undefined,
    telegramBotToken: env.isTelegramEnabled ? env.telegramBotToken || undefined : undefined,
  };
}

/**
 * Notifications sent to several people post the same message to the workspace's channel once per person;
 * the channel gets it once. Kept in memory for a minute.
 */
const recentChannelPosts = new Map<string, number>();
const CHANNEL_DEDUPE_MS = 60_000;
export function firstChannelPost(key: string, now = Date.now()): boolean {
  for (const [k, at] of recentChannelPosts) if (now - at > CHANNEL_DEDUPE_MS) recentChannelPosts.delete(k);
  if (recentChannelPosts.has(key)) return false;
  recentChannelPosts.set(key, now);
  return true;
}

const readSecret = (c?: IChatChannelConfig | null): string | undefined => {
  if (!c?.secretEnc) return undefined;
  try {
    return decryptSecret(c.secretEnc);
  } catch {
    return undefined;
  }
};

/** A workspace's destinations, secrets readable, or null when it has none or the id isn't a workspace id. */
export async function loadWorkspaceChat(workspaceId: unknown): Promise<WorkspaceChat | null> {
  if (!workspaceId || !mongoose.isValidObjectId(String(workspaceId))) return null;
  const doc = await WorkspaceChatDestination.findOne({ taskflowOrganizationId: new mongoose.Types.ObjectId(String(workspaceId)) }).lean();
  if (!doc) return null;
  return {
    workspaceId: String(workspaceId),
    slack: { token: readSecret(doc.slack), channel: doc.slack?.target || undefined, events: doc.slack?.events ?? [] },
    teams: { webhookUrl: readSecret(doc.teams), events: doc.teams?.events ?? [] },
    telegram: { token: readSecret(doc.telegram), chatId: doc.telegram?.target || undefined, events: doc.telegram?.events ?? [] },
    discord: { webhookUrl: readSecret(doc.discord), events: doc.discord?.events ?? [] },
  };
}

export async function getUserContacts(userId: string): Promise<NotificationContacts> {
  if (!mongoose.isValidObjectId(userId)) return {};
  const doc = await NotificationPreference.findOne({ userId: new mongoose.Types.ObjectId(userId) }).select('contacts').lean();
  return (doc?.contacts ?? {}) as NotificationContacts;
}

// ── A person's own contacts ─────────────────────────────────────────────────

const SLACK_MEMBER = /^[UW][A-Z0-9]{6,20}$/;
const TELEGRAM_CHAT = /^-?\d{3,20}$/;

/** The contacts as the person sees them: what they typed, and the international form of the numbers. */
export function contactsView(c: NotificationContacts | null | undefined) {
  return {
    phone: c?.phone ?? '',
    phoneE164: c?.phoneE164 ?? '',
    whatsapp: c?.whatsapp ?? '',
    whatsappE164: c?.whatsappE164 ?? '',
    slackUserId: c?.slackUserId ?? '',
    telegramChatId: c?.telegramChatId ?? '',
  };
}

/**
 * Checks and stores a person's own contacts. A number is kept with its international form, read with the
 * workspace's company country when it has no country code; a number that can't be read is refused.
 */
export async function updateUserContacts(userId: string, input: unknown, workspaceId?: string | null): Promise<ReturnType<typeof contactsView>> {
  if (!input || typeof input !== 'object') throw new ApiError(400, 'contacts must be an object');
  const body = input as Record<string, unknown>;
  const text = (key: string, max: number): string | null | undefined => {
    if (!(key in body)) return undefined;
    const v = body[key];
    if (v === null || v === undefined || v === '') return null;
    if (typeof v !== 'string') throw new ApiError(400, `${key} must be text`);
    const t = v.trim();
    if (t.length > max) throw new ApiError(400, `${key} is too long`);
    return t || null;
  };
  const $set: Record<string, string | null> = {};
  const country = workspaceId ? await companyCountry(workspaceId) : null;
  for (const [key, e164Key, label] of [
    ['phone', 'phoneE164', 'SMS number'],
    ['whatsapp', 'whatsappE164', 'WhatsApp number'],
  ] as const) {
    const v = text(key, 40);
    if (v === undefined) continue;
    if (v === null) {
      $set[`contacts.${key}`] = null;
      $set[`contacts.${e164Key}`] = null;
      continue;
    }
    const e164 = phoneE164(v, country ?? undefined);
    if (!e164) throw new ApiError(400, `${label} can't be read. Enter it with the country code, for example +91 98765 43210`);
    $set[`contacts.${key}`] = v;
    $set[`contacts.${e164Key}`] = e164;
  }
  const slack = text('slackUserId', 40);
  if (slack !== undefined) {
    if (slack && !SLACK_MEMBER.test(slack.toUpperCase())) throw new ApiError(400, 'Slack member id looks like U01ABCDEF (Profile, More, Copy member ID)');
    $set['contacts.slackUserId'] = slack ? slack.toUpperCase() : null;
  }
  const tg = text('telegramChatId', 40);
  if (tg !== undefined) {
    if (tg && !TELEGRAM_CHAT.test(tg)) throw new ApiError(400, 'Telegram chat id is a number, such as 123456789');
    $set['contacts.telegramChatId'] = tg;
  }
  const oid = new mongoose.Types.ObjectId(userId);
  if (Object.keys($set).length) await NotificationPreference.updateOne({ userId: oid }, { $set }, { upsert: true });
  return contactsView(await getUserContacts(userId));
}

// ── A workspace's own destinations ──────────────────────────────────────────

/** Webhook hosts that are accepted, so a webhook field can't be used to call an address inside our network. */
const TEAMS_HOSTS = [/\.webhook\.office\.com$/i, /\.logic\.azure\.com$/i, /\.powerplatform\.com$/i, /^outlook\.office\.com$/i];
const DISCORD_HOSTS = [/^(canary\.|ptb\.)?discord(app)?\.com$/i];

export function checkWebhookUrl(provider: 'teams' | 'discord', raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ApiError(400, `${provider === 'teams' ? 'Teams' : 'Discord'} webhook address is not a web address`);
  }
  const hosts = provider === 'teams' ? TEAMS_HOSTS : DISCORD_HOSTS;
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !hosts.some((h) => h.test(url.hostname))) {
    throw new ApiError(400, provider === 'teams' ? 'Teams webhook must be an https address from Teams (webhook.office.com) or Power Automate' : 'Discord webhook must be an https://discord.com/api/webhooks/ address');
  }
  if (provider === 'discord' && !url.pathname.startsWith('/api/webhooks/')) throw new ApiError(400, 'Discord webhook must be an https://discord.com/api/webhooks/ address');
  return url.toString();
}

const SLACK_CHANNEL = /^(#[a-z0-9][a-z0-9._-]{0,79}|[CG][A-Z0-9]{6,20})$/;
const TELEGRAM_TARGET = /^(-?\d{3,20}|@[A-Za-z][A-Za-z0-9_]{4,31})$/;

function channelView(c: IChatChannelConfig | undefined | null) {
  return { connected: Boolean(c?.secretEnc), secretLast4: c?.secretLast4 ?? null, target: c?.target ?? '', events: c?.events ?? [] };
}

export async function getWorkspaceChat(userId: string, workspaceId: string | null | undefined) {
  if (!workspaceId || !mongoose.isValidObjectId(workspaceId)) throw new ApiError(400, 'Active workspace required');
  const canEdit = await isWorkspaceAdmin(userId, workspaceId);
  const doc = await WorkspaceChatDestination.findOne({ taskflowOrganizationId: new mongoose.Types.ObjectId(workspaceId) }).lean();
  const allowed = { slack: env.isSlackEnabled, teams: env.isTeamsEnabled, telegram: env.isTelegramEnabled, discord: env.isDiscordEnabled };
  if (!canEdit) {
    // Members only learn which channels exist, not their settings.
    return { canEdit, allowed, destinations: Object.fromEntries(CHAT_PROVIDERS.map((p) => [p, { connected: Boolean(doc?.[p]?.secretEnc), secretLast4: null, target: '', events: [] }])) };
  }
  return { canEdit, allowed, destinations: Object.fromEntries(CHAT_PROVIDERS.map((p) => [p, channelView(doc?.[p])])) };
}

type ChannelInput = { secret?: unknown; target?: unknown; events?: unknown; disconnect?: unknown };

/** Workspace admins only. A secret left out keeps the stored one; `disconnect: true` removes the provider's settings. */
export async function updateWorkspaceChat(userId: string, workspaceId: string | null | undefined, input: unknown) {
  if (!workspaceId || !mongoose.isValidObjectId(workspaceId)) throw new ApiError(400, 'Active workspace required');
  if (!(await isWorkspaceAdmin(userId, workspaceId))) throw new ApiError(403, 'Workspace admin access required');
  if (!input || typeof input !== 'object') throw new ApiError(400, 'Body must be an object');
  const body = input as Partial<Record<ChatProvider, ChannelInput>>;
  const $set: Record<string, unknown> = { updatedBy: new mongoose.Types.ObjectId(userId) };
  for (const provider of CHAT_PROVIDERS) {
    const row = body[provider];
    if (row === undefined) continue;
    if (!row || typeof row !== 'object') throw new ApiError(400, `${provider} must be an object`);
    if (row.disconnect === true) {
      $set[provider] = { secretEnc: null, secretLast4: null, target: null, events: [] };
      continue;
    }
    if (row.events !== undefined) {
      if (!Array.isArray(row.events) || row.events.some((e) => typeof e !== 'string' || !isNotificationEventKey(e))) throw new ApiError(400, `${provider}.events must be a list of notification events`);
      $set[`${provider}.events`] = [...new Set(row.events as NotificationEventKey[])];
    }
    if (row.target !== undefined && (provider === 'slack' || provider === 'telegram')) {
      const t = typeof row.target === 'string' ? row.target.trim() : '';
      if (t && !(provider === 'slack' ? SLACK_CHANNEL.test(t) : TELEGRAM_TARGET.test(t))) {
        throw new ApiError(400, provider === 'slack' ? 'Slack channel is a channel id (C…) or #channel-name' : 'Telegram chat is a chat id, such as -1001234567890, or @channelname');
      }
      $set[`${provider}.target`] = t || null;
    }
    if (row.secret !== undefined && row.secret !== null && row.secret !== '') {
      if (typeof row.secret !== 'string' || row.secret.length > 500) throw new ApiError(400, `${provider} secret must be text`);
      let secret = row.secret.trim();
      if (provider === 'teams' || provider === 'discord') secret = checkWebhookUrl(provider, secret);
      else if (provider === 'slack' && !/^xoxb-[A-Za-z0-9-]{10,}$/.test(secret)) throw new ApiError(400, 'Slack bot token starts with xoxb-');
      else if (provider === 'telegram' && !/^\d{5,15}:[A-Za-z0-9_-]{30,}$/.test(secret)) throw new ApiError(400, 'Telegram bot token looks like 123456:ABC-DEF…');
      $set[`${provider}.secretEnc`] = encryptSecret(secret);
      $set[`${provider}.secretLast4`] = secret.slice(-4);
    }
  }
  await WorkspaceChatDestination.updateOne({ taskflowOrganizationId: new mongoose.Types.ObjectId(workspaceId) }, { $set }, { upsert: true });
  return getWorkspaceChat(userId, workspaceId);
}
