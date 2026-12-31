import { useEffect, useState } from 'react';
import { api } from '../../lib/api';
import { stateOf } from './mailboxState';
import { Field, GhostButton, PrimaryButton, Select, TextInput } from '../../components/moduleKit';

/** AUT-250: mailboxes that turn emails into tickets, per workspace. Passwords go in and are never shown again. */
import type { Mailbox } from './mailboxState';

type Form = {
  name: string;
  address: string;
  displayName: string;
  imapHost: string;
  imapPort: number;
  imapUser: string;
  password: string;
  smtpHost: string;
  smtpPort: number;
  smtpUser: string;
  smtpPassword: string;
  folder: string;
  intervalMinutes: number;
  defaultQueue: string;
  defaultPriority: Mailbox['defaultPriority'];
  acknowledge: boolean;
  active: boolean;
};

const blank: Form = { name: '', address: '', displayName: '', imapHost: '', imapPort: 993, imapUser: '', password: '', smtpHost: '', smtpPort: 465, smtpUser: '', smtpPassword: '', folder: 'INBOX', intervalMinutes: 1, defaultQueue: 'email', defaultPriority: 'medium', acknowledge: true, active: true };

const formOf = (m: Mailbox): Form => ({
  name: m.name,
  address: m.address,
  displayName: m.displayName,
  imapHost: m.imap.host,
  imapPort: m.imap.port,
  imapUser: m.imap.user,
  password: '',
  smtpHost: m.smtp?.host ?? '',
  smtpPort: m.smtp?.port ?? 465,
  smtpUser: m.smtp?.user ?? '',
  smtpPassword: '',
  folder: m.folder,
  intervalMinutes: m.intervalMinutes,
  defaultQueue: m.defaultQueue,
  defaultPriority: m.defaultPriority,
  acknowledge: m.acknowledge,
  active: m.active,
});

export function SupportMailboxes({ token, canManage, queues }: { token: string | null; canManage: boolean; queues: string[] }) {
  const [rows, setRows] = useState<Mailbox[]>([]);
  const [editing, setEditing] = useState<{ id: string | null; form: Form } | null>(null);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  // AUT-358: which provider sign-ins this server offers, and the result of one that just came back.
  const [providers, setProviders] = useState<Array<{ provider: 'microsoft' | 'google'; label: string; available: boolean }>>([]);
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const back = q.get('mailboxMessage');
    if (!back) return;
    setMsg(back);
    q.delete('mailbox');
    q.delete('mailboxMessage');
    window.history.replaceState(null, '', `${window.location.pathname}${q.toString() ? `?${q}` : ''}`);
  }, []);
  useEffect(() => {
    if (!token || !canManage) return;
    void api.get<typeof providers>('/service/mailboxes/oauth/providers', token).then((r) => r.success && Array.isArray(r.data) && setProviders(r.data));
  }, [token, canManage]);
  async function signIn(provider: 'microsoft' | 'google', mailboxId?: string) {
    if (!token) return;
    setBusy(true);
    const r = await api.post<{ url: string }>(`/service/mailboxes/oauth/${provider}/start`, mailboxId ? { mailboxId } : {}, token);
    setBusy(false);
    if (r.success && r.data?.url) window.location.assign(r.data.url);
    else setMsg(r.message ?? 'Could not start the sign-in');
  }

  const load = async () => {
    if (!token) return;
    const r = await api.get<Mailbox[]>('/service/mailboxes', token);
    if (r.success && Array.isArray(r.data)) setRows(r.data);
  };
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  const current = editing ? rows.find((r) => r.id === editing.id) : undefined;
  const set = (patch: Partial<Form>) => setEditing((e) => (e ? { ...e, form: { ...e.form, ...patch } } : e));

  async function save() {
    if (!token || !editing) return;
    const f = editing.form;
    const oauth = current?.authType === 'oauth';
    const body = {
      name: f.name,
      address: f.address,
      displayName: f.displayName,
      ...(oauth
        ? {}
        : {
            imap: { host: f.imapHost, port: Number(f.imapPort), secure: true, user: f.imapUser },
            smtp: f.smtpHost ? { host: f.smtpHost, port: Number(f.smtpPort), secure: true, user: f.smtpUser } : null,
          }),
      ...(f.password ? { password: f.password } : {}),
      ...(f.smtpPassword ? { smtpPassword: f.smtpPassword } : {}),
      folder: f.folder,
      intervalMinutes: Number(f.intervalMinutes),
      defaultQueue: f.defaultQueue,
      defaultPriority: f.defaultPriority,
      acknowledge: f.acknowledge,
      active: f.active,
    };
    setBusy(true);
    const r = editing.id ? await api.patch<Mailbox>(`/service/mailboxes/${editing.id}`, body, token) : await api.post<Mailbox>('/service/mailboxes', body, token);
    setBusy(false);
    if (r.success) {
      setEditing(null);
      setMsg('Saved. The mailbox is checked within a minute.');
      await load();
    } else setMsg(r.message ?? 'Could not save');
  }

  async function act(id: string, kind: 'test' | 'check' | 'delete') {
    if (!token) return;
    if (kind === 'delete' && !window.confirm('Remove this mailbox? Emails to it stop becoming tickets; tickets already made stay.')) return;
    setBusy(true);
    const r = kind === 'delete' ? await api.delete(`/service/mailboxes/${id}`, token) : await api.post<{ ok: boolean; imap?: string; smtp?: string | null; processed?: number; error?: string }>(`/service/mailboxes/${id}/${kind}`, {}, token);
    setBusy(false);
    const d = (r.data ?? {}) as { ok?: boolean; imap?: string; smtp?: string | null; processed?: number; error?: string };
    if (!r.success) setMsg(r.message ?? 'Failed');
    else if (kind === 'test') setMsg(d.ok ? 'Connection works.' : `Incoming: ${d.imap ?? '?'}${d.smtp ? `; outgoing: ${d.smtp}` : ''}`);
    else if (kind === 'check') setMsg(d.ok ? `Checked: ${d.processed ?? 0} new email${d.processed === 1 ? '' : 's'}.` : `Check failed: ${d.error ?? ''}`);
    else setMsg('Removed.');
    await load();
  }

  return (
    <div className="rounded-xl border border-[color:var(--border-subtle)] p-4 space-y-3 lg:col-span-2" aria-label="Support mailboxes">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">Support mailboxes</h2>
          <p className="text-xs text-[color:var(--text-muted)]">Emails to these addresses become tickets in their queue; replies go back from the same address.</p>
        </div>
        {canManage && !editing && (
          <div className="flex flex-wrap gap-2">
            {providers.filter((p) => p.available).map((p) => (
              <GhostButton key={p.provider} disabled={busy} onClick={() => signIn(p.provider)}>
                Sign in with {p.label}
              </GhostButton>
            ))}
            <GhostButton onClick={() => setEditing({ id: null, form: blank })}>Add with a password</GhostButton>
          </div>
        )}
      </div>
      {rows.length === 0 && !editing && <p className="text-sm text-[color:var(--text-muted)]">No mailbox yet, so emails don’t become tickets.</p>}
      {rows.map((m) => (
        <div key={m.id} className="flex flex-wrap items-center justify-between gap-2 border-t border-[color:var(--border-subtle)] pt-2 text-sm">
          <div>
            <p>
              <span className="font-medium">{m.name}</span> {m.address} <span className="text-[color:var(--text-muted)]">to queue {m.defaultQueue}</span>
              {m.authType === 'oauth' && (
                <span className="text-[color:var(--text-muted)]">
                  {' '}· signed in with {m.oauthProvider === 'google' ? 'Google' : 'Microsoft 365'}
                  {m.oauthAccount && m.oauthAccount !== m.address ? ` as ${m.oauthAccount}` : ''}
                </span>
              )}
            </p>
            <p className={`text-xs ${m.paused || m.lastError ? 'text-[color:var(--danger,#b91c1c)]' : 'text-[color:var(--text-muted)]'}`}>
              {stateOf(m)}
              {!m.smtp && m.active ? '. Replies are sent from the server’s address, as no outgoing server is set.' : ''}
            </p>
          </div>
          {canManage && (
            <div className="flex gap-2">
              <GhostButton disabled={busy} onClick={() => setEditing({ id: m.id, form: formOf(m) })}>Change</GhostButton>
              {m.authType === 'oauth' && m.oauthProvider && (
                <GhostButton disabled={busy} onClick={() => signIn(m.oauthProvider!, m.id)}>Sign in again</GhostButton>
              )}
              <GhostButton disabled={busy} onClick={() => act(m.id, 'test')}>Test</GhostButton>
              <GhostButton disabled={busy} onClick={() => act(m.id, 'check')}>Check now</GhostButton>
              <GhostButton disabled={busy} onClick={() => act(m.id, 'delete')}>Remove</GhostButton>
            </div>
          )}
        </div>
      ))}
      {editing && canManage && (
        <div className="grid gap-3 border-t border-[color:var(--border-subtle)] pt-3 sm:grid-cols-2">
          <Field label="Name">
            <TextInput value={editing.form.name} onChange={(e) => set({ name: e.target.value })} placeholder="Support" />
          </Field>
          <Field label="Email address">
            <TextInput value={editing.form.address} onChange={(e) => set({ address: e.target.value })} placeholder="support@yourcompany.com" />
          </Field>
          {current?.authType !== 'oauth' && (
            <>
          <Field label="Incoming server (IMAP)">
            <TextInput value={editing.form.imapHost} onChange={(e) => set({ imapHost: e.target.value })} placeholder="imap.yourcompany.com" />
          </Field>
          <Field label="Incoming port">
            <TextInput type="number" value={editing.form.imapPort} onChange={(e) => set({ imapPort: Number(e.target.value) })} />
          </Field>
          <Field label="User name (empty = the address)">
            <TextInput value={editing.form.imapUser} onChange={(e) => set({ imapUser: e.target.value })} autoComplete="off" />
          </Field>
          <Field label="Password">
            <TextInput type="password" value={editing.form.password} onChange={(e) => set({ password: e.target.value })} placeholder={current?.hasPassword ? 'Saved; leave empty to keep it' : ''} autoComplete="new-password" />
          </Field>
          <Field label="Outgoing server (SMTP), for replies">
            <TextInput value={editing.form.smtpHost} onChange={(e) => set({ smtpHost: e.target.value })} placeholder="smtp.yourcompany.com" />
          </Field>
          <Field label="Outgoing port">
            <TextInput type="number" value={editing.form.smtpPort} onChange={(e) => set({ smtpPort: Number(e.target.value) })} />
          </Field>
          <Field label="Outgoing password (empty = the same)">
            <TextInput type="password" value={editing.form.smtpPassword} onChange={(e) => set({ smtpPassword: e.target.value })} placeholder={current?.hasSmtpPassword ? 'Saved; leave empty to keep it' : ''} autoComplete="new-password" />
          </Field>
            </>
          )}
          <Field label="Sender name">
            <TextInput value={editing.form.displayName} onChange={(e) => set({ displayName: e.target.value })} placeholder="Company support" />
          </Field>
          <Field label="Folder">
            <TextInput value={editing.form.folder} onChange={(e) => set({ folder: e.target.value })} />
          </Field>
          <Field label="Check every (minutes)">
            <TextInput type="number" min={1} max={60} value={editing.form.intervalMinutes} onChange={(e) => set({ intervalMinutes: Number(e.target.value) })} />
          </Field>
          <Field label="Queue">
            <TextInput list="mailbox-queues" value={editing.form.defaultQueue} onChange={(e) => set({ defaultQueue: e.target.value })} />
            <datalist id="mailbox-queues">
              {queues.map((q) => (
                <option key={q} value={q} />
              ))}
            </datalist>
          </Field>
          <Field label="Priority">
            <Select value={editing.form.defaultPriority} onChange={(e) => set({ defaultPriority: e.target.value as Form['defaultPriority'] })}>
              <option value="low">Low</option>
              <option value="medium">Medium</option>
              <option value="high">High</option>
              <option value="urgent">Urgent</option>
            </Select>
          </Field>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={editing.form.acknowledge} onChange={(e) => set({ acknowledge: e.target.checked })} />
            Send an acknowledgement for new tickets
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={editing.form.active} onChange={(e) => set({ active: e.target.checked })} />
            Turn emails into tickets
          </label>
          <div className="flex gap-2 sm:col-span-2">
            <PrimaryButton disabled={busy} onClick={save}>
              Save mailbox
            </PrimaryButton>
            <GhostButton onClick={() => setEditing(null)}>Cancel</GhostButton>
          </div>
        </div>
      )}
      {msg && (
        <p className="text-xs text-[color:var(--text-muted)]" role="status">
          {msg}
        </p>
      )}
    </div>
  );
}
