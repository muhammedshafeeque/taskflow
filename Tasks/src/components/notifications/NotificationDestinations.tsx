import { useEffect, useState } from 'react';
import {
  notificationsApi,
  type ChatProvider,
  type NotificationContacts,
  type NotificationEventDescriptor,
  type WorkspaceChatSettings,
} from '../../lib/api';

/**
 * Where SMS, WhatsApp and chat app notifications go (AUT-438): the person's own numbers and chat ids, and, for
 * workspace admins, the workspace's own Slack, Teams, Telegram and Discord channels and the events posted there.
 */

const inputClass =
  'h-9 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 text-sm text-[color:var(--text-primary)] focus:outline-none focus:ring-2 focus:ring-[color:var(--accent)]/40';

const PROVIDERS: Array<{ key: ChatProvider; label: string; secretLabel: string; secretHint: string; targetLabel?: string; targetHint?: string }> = [
  { key: 'slack', label: 'Slack', secretLabel: 'Bot token', secretHint: 'xoxb-…', targetLabel: 'Channel', targetHint: 'C0123ABCD or #team-alerts' },
  { key: 'teams', label: 'Microsoft Teams', secretLabel: 'Incoming webhook address', secretHint: 'https://….webhook.office.com/…' },
  { key: 'telegram', label: 'Telegram', secretLabel: 'Bot token', secretHint: '123456:ABC-DEF…', targetLabel: 'Chat', targetHint: '-1001234567890 or @channelname' },
  { key: 'discord', label: 'Discord', secretLabel: 'Webhook address', secretHint: 'https://discord.com/api/webhooks/…' },
];

type Drafts = Record<ChatProvider, { secret: string; target: string; events: string[] }>;

const emptyContacts: NotificationContacts = { phone: '', phoneE164: '', whatsapp: '', whatsappE164: '', slackUserId: '', telegramChatId: '' };

export function NotificationDestinations({
  token,
  events,
  contacts: initialContacts,
}: {
  token: string;
  events: NotificationEventDescriptor[];
  contacts?: NotificationContacts;
}) {
  const [contacts, setContacts] = useState<NotificationContacts>(initialContacts ?? emptyContacts);
  const [contactsSaving, setContactsSaving] = useState(false);
  const [contactsMessage, setContactsMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [chat, setChat] = useState<WorkspaceChatSettings | null>(null);
  const [drafts, setDrafts] = useState<Drafts | null>(null);
  const [chatSaving, setChatSaving] = useState<ChatProvider | null>(null);
  const [chatMessage, setChatMessage] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    if (initialContacts) setContacts(initialContacts);
  }, [initialContacts]);

  useEffect(() => {
    let active = true;
    void notificationsApi.getWorkspaceChat(token).then((res) => {
      if (!active || !res.success || !res.data) return;
      setChat(res.data);
      setDrafts(toDrafts(res.data));
    });
    return () => {
      active = false;
    };
  }, [token]);

  const saveContacts = async () => {
    setContactsSaving(true);
    setContactsMessage(null);
    const res = await notificationsApi.updateContacts(
      { phone: contacts.phone, whatsapp: contacts.whatsapp, slackUserId: contacts.slackUserId, telegramChatId: contacts.telegramChatId },
      token
    );
    setContactsSaving(false);
    if (res.success && res.data?.contacts) {
      setContacts(res.data.contacts);
      setContactsMessage({ ok: true, text: 'Saved.' });
    } else {
      setContactsMessage({ ok: false, text: (res as { message?: string }).message ?? 'Could not save.' });
    }
  };

  const saveChannel = async (provider: ChatProvider, disconnect = false) => {
    if (!drafts) return;
    setChatSaving(provider);
    setChatMessage(null);
    const d = drafts[provider];
    const body = disconnect
      ? { [provider]: { disconnect: true } }
      : { [provider]: { ...(d.secret ? { secret: d.secret } : {}), target: d.target, events: d.events } };
    const res = await notificationsApi.updateWorkspaceChat(body, token);
    setChatSaving(null);
    if (res.success && res.data) {
      setChat(res.data);
      setDrafts(toDrafts(res.data));
      setChatMessage({ ok: true, text: disconnect ? 'Disconnected.' : 'Saved.' });
    } else {
      setChatMessage({ ok: false, text: (res as { message?: string }).message ?? 'Could not save.' });
    }
  };

  const contactField = (key: 'phone' | 'whatsapp' | 'slackUserId' | 'telegramChatId', label: string, hint: string, help: string) => (
    <label className="block space-y-1">
      <span className="text-[12px] font-medium text-[color:var(--text-primary)]">{label}</span>
      <input
        className={inputClass}
        value={contacts[key]}
        placeholder={hint}
        onChange={(e) => setContacts((c) => ({ ...c, [key]: e.target.value }))}
      />
      <span className="block text-[11px] text-[color:var(--text-muted)]">{help}</span>
    </label>
  );

  return (
    <div className="space-y-4">
      <section className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4 sm:p-5 space-y-4">
        <div>
          <h2 className="text-base font-semibold text-[color:var(--text-primary)]">Where your messages go</h2>
          <p className="mt-1 text-[13px] text-[color:var(--text-muted)] max-w-2xl">
            SMS, WhatsApp, Slack and Telegram notifications are sent only to you, at the numbers and ids below. A channel
            with nothing filled in sends you nothing.
          </p>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          {contactField('phone', 'SMS number', '+91 98765 43210', contacts.phoneE164 ? `Sent to ${contacts.phoneE164}` : 'With the country code.')}
          {contactField('whatsapp', 'WhatsApp number', '+91 98765 43210', contacts.whatsappE164 ? `Sent to ${contacts.whatsappE164}` : 'With the country code.')}
          {contactField('slackUserId', 'Slack member id', 'U01ABCDEF', 'In Slack: your profile, More, Copy member ID. Messages come from the workspace’s Slack bot.')}
          {contactField('telegramChatId', 'Telegram chat id', '123456789', 'Start a chat with the workspace’s bot first, then enter your chat id.')}
        </div>
        <div className="flex items-center justify-end gap-3">
          {contactsMessage && (
            <span role="status" className={`text-[12px] ${contactsMessage.ok ? 'text-emerald-400' : 'text-red-400'}`}>
              {contactsMessage.text}
            </span>
          )}
          <button
            type="button"
            onClick={() => void saveContacts()}
            disabled={contactsSaving}
            className="btn-primary h-9 px-4 rounded-lg text-sm font-medium disabled:opacity-50"
          >
            {contactsSaving ? 'Saving…' : 'Save contacts'}
          </button>
        </div>
      </section>

      {chat && drafts && (
        <section className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4 sm:p-5 space-y-4">
          <div>
            <h2 className="text-base font-semibold text-[color:var(--text-primary)]">Workspace chat channels</h2>
            <p className="mt-1 text-[13px] text-[color:var(--text-muted)] max-w-2xl">
              {chat.canEdit
                ? 'Connect this workspace’s own channels and choose which events are posted there. Only this workspace’s notifications reach them, and only for people who turned the app on for that event.'
                : 'Channels this workspace has connected. A workspace admin sets them up.'}
            </p>
          </div>
          {chatMessage && (
            <p role="status" className={`text-[12px] ${chatMessage.ok ? 'text-emerald-400' : 'text-red-400'}`}>
              {chatMessage.text}
            </p>
          )}
          <div className="space-y-4">
            {PROVIDERS.map((p) => {
              const current = chat.destinations[p.key];
              const d = drafts[p.key];
              if (!chat.allowed[p.key]) {
                return (
                  <div key={p.key} className="text-[12px] text-[color:var(--text-muted)]">
                    {p.label}: not turned on for this server.
                  </div>
                );
              }
              if (!chat.canEdit) {
                return (
                  <div key={p.key} className="text-[13px] text-[color:var(--text-primary)]">
                    {p.label}: {current.connected ? 'connected' : 'not connected'}
                  </div>
                );
              }
              return (
                <fieldset key={p.key} className="rounded-lg border border-[color:var(--border-subtle)] p-3 space-y-3">
                  <legend className="px-1 text-[13px] font-semibold text-[color:var(--text-primary)]">
                    {p.label} {current.connected ? <span className="font-normal text-emerald-400">connected (…{current.secretLast4})</span> : null}
                  </legend>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <label className="block space-y-1">
                      <span className="text-[12px] font-medium">{p.secretLabel}</span>
                      <input
                        className={inputClass}
                        type="password"
                        autoComplete="off"
                        value={d.secret}
                        placeholder={current.connected ? 'Leave empty to keep the saved one' : p.secretHint}
                        onChange={(e) => setDrafts((all) => all && { ...all, [p.key]: { ...all[p.key], secret: e.target.value } })}
                      />
                    </label>
                    {p.targetLabel && (
                      <label className="block space-y-1">
                        <span className="text-[12px] font-medium">{p.targetLabel}</span>
                        <input
                          className={inputClass}
                          value={d.target}
                          placeholder={p.targetHint}
                          onChange={(e) => setDrafts((all) => all && { ...all, [p.key]: { ...all[p.key], target: e.target.value } })}
                        />
                      </label>
                    )}
                  </div>
                  <label className="block space-y-1">
                    <span className="text-[12px] font-medium">Events posted to this channel</span>
                    <select
                      multiple
                      className="w-full min-h-[7rem] rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] p-2 text-sm"
                      value={d.events}
                      onChange={(e) => {
                        const picked = Array.from(e.target.selectedOptions).map((o) => o.value);
                        setDrafts((all) => all && { ...all, [p.key]: { ...all[p.key], events: picked } });
                      }}
                    >
                      {events.map((ev) => (
                        <option key={ev.key} value={ev.key}>
                          {ev.label}
                        </option>
                      ))}
                    </select>
                    <span className="block text-[11px] text-[color:var(--text-muted)]">
                      {d.events.length ? `${d.events.length} chosen.` : 'None chosen: nothing is posted to the channel.'} Hold Ctrl or Cmd to pick several.
                    </span>
                  </label>
                  <div className="flex items-center justify-end gap-2">
                    {current.connected && (
                      <button
                        type="button"
                        onClick={() => void saveChannel(p.key, true)}
                        disabled={chatSaving === p.key}
                        className="h-9 px-3 rounded-lg border border-[color:var(--border-subtle)] text-sm disabled:opacity-40"
                      >
                        Disconnect
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void saveChannel(p.key)}
                      disabled={chatSaving === p.key}
                      className="btn-primary h-9 px-4 rounded-lg text-sm font-medium disabled:opacity-50"
                    >
                      {chatSaving === p.key ? 'Saving…' : `Save ${p.label}`}
                    </button>
                  </div>
                </fieldset>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}

function toDrafts(s: WorkspaceChatSettings): Drafts {
  const one = (k: ChatProvider) => ({ secret: '', target: s.destinations[k]?.target ?? '', events: s.destinations[k]?.events ?? [] });
  return { slack: one('slack'), teams: one('teams'), telegram: one('telegram'), discord: one('discord') };
}
