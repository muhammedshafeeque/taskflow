import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { encryptSecret } from '../../utils/secretCrypto';
import { logAudit } from '../auditLogs/logAudit';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { SupportMailbox, type ISupportMailbox } from './models/supportMailbox.model';
import { checkMailbox, imapClientFor, smtpAuthFor } from './emailInbound';
import { forgetMailboxToken } from './mailboxOAuth';

/**
 * AUT-250: a workspace's support mailboxes, set up in Service desk settings by whoever holds
 * service.mailbox.manage. Passwords go in and are never sent back or logged.
 */
const PRIORITIES = ['low', 'medium', 'high', 'urgent'] as const;
const text = (v: unknown, max = 300) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** What the settings page shows: never a password, only whether one is saved. */
export function publicMailbox(m: ISupportMailbox & { passwordEnc?: string; smtpPasswordEnc?: string }) {
  return {
    id: String(m._id),
    name: m.name,
    address: m.address,
    displayName: m.displayName ?? '',
    imap: { host: m.imap.host, port: m.imap.port, secure: m.imap.secure !== false, user: m.imap.user ?? '' },
    smtp: m.smtp?.host ? { host: m.smtp.host, port: m.smtp.port, secure: m.smtp.secure !== false, user: m.smtp.user ?? '' } : null,
    hasPassword: Boolean(m.passwordEnc),
    hasSmtpPassword: Boolean(m.smtpPasswordEnc),
    // AUT-358: signed in with Microsoft 365 or Google instead of a password.
    authType: m.authType === 'oauth' ? 'oauth' : 'password',
    oauthProvider: m.authType === 'oauth' ? m.oauthProvider ?? null : null,
    oauthAccount: m.authType === 'oauth' ? m.oauthAccount ?? null : null,
    folder: m.folder,
    intervalMinutes: m.intervalMinutes,
    defaultQueue: m.defaultQueue,
    defaultPriority: m.defaultPriority,
    acknowledge: m.acknowledge !== false,
    active: m.active !== false,
    lastCheckAt: m.lastCheckAt ?? null,
    lastSuccessAt: m.lastSuccessAt ?? null,
    lastError: m.lastError ?? null,
    failures: m.failures ?? 0,
    paused: Boolean(m.pausedAt),
  };
}

const SECRETS = '+passwordEnc +smtpPasswordEnc +oauthRefreshEnc';

export async function listMailboxes(workspaceId: string | null | undefined) {
  const org = toOrgOid(requireWorkspaceId(workspaceId));
  const rows = await SupportMailbox.find({ taskflowOrganizationId: org }).select(SECRETS).sort({ name: 1 }).lean();
  return rows.map((r) => publicMailbox(r as never));
}

type Input = Record<string, unknown>;

function server(v: unknown, fallbackPort: number) {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  const host = text(o.host, 200);
  if (!host) return null;
  if (!/^[A-Za-z0-9.-]+$/.test(host)) throw new ApiError(400, `"${host}" is not a server name`);
  const port = Number(o.port) || fallbackPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ApiError(400, 'Port must be between 1 and 65535');
  return { host, port, secure: o.secure !== false, user: text(o.user, 200) || undefined };
}

/** Create (no id) or change a mailbox. A password left empty keeps the saved one. Saving resumes a paused mailbox. */
export async function saveMailbox(workspaceId: string | null | undefined, userId: string, input: Input, id?: string) {
  const orgId = requireWorkspaceId(workspaceId);
  const org = toOrgOid(orgId);
  let doc = id
    ? await SupportMailbox.findOne({ _id: mongoose.isValidObjectId(id) ? id : null, taskflowOrganizationId: org }).select(SECRETS)
    : new SupportMailbox({ taskflowOrganizationId: org, createdBy: userId });
  if (!doc) throw new ApiError(404, 'Mailbox not found');
  const changed: string[] = [];
  const set = <K extends keyof ISupportMailbox>(k: K, v: ISupportMailbox[K]) => {
    if (JSON.stringify(doc![k]) !== JSON.stringify(v)) changed.push(String(k));
    (doc as unknown as ISupportMailbox)[k] = v;
  };

  if (input.address !== undefined || !id) {
    const address = text(input.address, 200).toLowerCase();
    if (!EMAIL.test(address)) throw new ApiError(400, 'Enter the mailbox email address');
    const taken = await SupportMailbox.findOne({ address, _id: { $ne: doc._id } }).select('taskflowOrganizationId').lean();
    if (taken) throw new ApiError(409, 'That address is already set up as a support mailbox');
    set('address', address);
  }
  if (input.name !== undefined || !id) set('name', text(input.name, 100) || doc.address);
  if (input.displayName !== undefined) set('displayName', text(input.displayName, 100));
  // A mailbox signed in with Microsoft or Google keeps that provider's servers (AUT-358).
  const oauth = doc.authType === 'oauth';
  if (!oauth && (input.imap !== undefined || !id)) {
    const imap = server(input.imap, 993);
    if (!imap) throw new ApiError(400, 'Enter the IMAP server');
    set('imap', imap);
  }
  if (!oauth && input.smtp !== undefined) set('smtp', server(input.smtp, 465));
  if (input.folder !== undefined) set('folder', text(input.folder, 200) || 'INBOX');
  if (input.intervalMinutes !== undefined) {
    const n = Number(input.intervalMinutes);
    if (!Number.isInteger(n) || n < 1 || n > 60) throw new ApiError(400, 'Check every 1 to 60 minutes');
    set('intervalMinutes', n);
  }
  if (input.defaultQueue !== undefined) set('defaultQueue', text(input.defaultQueue, 60) || 'email');
  if (input.defaultPriority !== undefined) {
    if (!PRIORITIES.includes(input.defaultPriority as (typeof PRIORITIES)[number])) throw new ApiError(400, 'Unknown priority');
    set('defaultPriority', input.defaultPriority as ISupportMailbox['defaultPriority']);
  }
  if (input.acknowledge !== undefined) set('acknowledge', input.acknowledge !== false);
  if (input.active !== undefined) set('active', input.active !== false);
  const password = typeof input.password === 'string' ? input.password : '';
  if (oauth && (password || input.smtpPassword)) throw new ApiError(400, 'This mailbox signs in with Microsoft or Google, so it takes no password. To use a password, remove it and add it again.');
  if (password) {
    doc.passwordEnc = encryptSecret(password);
    changed.push('password');
  }
  const smtpPassword = typeof input.smtpPassword === 'string' ? input.smtpPassword : '';
  if (smtpPassword) {
    doc.smtpPasswordEnc = encryptSecret(smtpPassword);
    changed.push('smtpPassword');
  }
  if (!oauth && !doc.passwordEnc) throw new ApiError(400, 'Enter the mailbox password');
  // Saving resumes a paused mailbox with a clean slate.
  doc.pausedAt = null;
  doc.failures = 0;
  doc.lastError = null;
  doc.updatedBy = new mongoose.Types.ObjectId(userId);
  await doc.save();
  logAudit({ userId, action: id ? 'service.mailbox.update' : 'service.mailbox.create', resourceType: 'support_mailbox', resourceId: String(doc._id), meta: { workspaceId: orgId, address: doc.address, changed } });
  return publicMailbox(doc.toObject() as never);
}

export async function deleteMailbox(workspaceId: string | null | undefined, userId: string, id: string) {
  const org = toOrgOid(requireWorkspaceId(workspaceId));
  const doc = await SupportMailbox.findOneAndDelete({ _id: mongoose.isValidObjectId(id) ? id : null, taskflowOrganizationId: org });
  if (!doc) throw new ApiError(404, 'Mailbox not found');
  forgetMailboxToken(doc._id);
  logAudit({ userId, action: 'service.mailbox.delete', resourceType: 'support_mailbox', resourceId: id, meta: { address: doc.address } });
  return { deleted: true };
}

async function loadWithSecrets(workspaceId: string | null | undefined, id: string) {
  const org = toOrgOid(requireWorkspaceId(workspaceId));
  const doc = await SupportMailbox.findOne({ _id: mongoose.isValidObjectId(id) ? id : null, taskflowOrganizationId: org }).select(SECRETS).lean();
  if (!doc) throw new ApiError(404, 'Mailbox not found');
  return doc as never as Parameters<typeof imapClientFor>[0];
}

/** Sign in to the mailbox's servers and open its folder, without reading anything. */
export async function testMailbox(workspaceId: string | null | undefined, id: string) {
  const m = await loadWithSecrets(workspaceId, id);
  const result: { imap: string; smtp: string | null } = { imap: 'ok', smtp: null };
  let client: Awaited<ReturnType<typeof imapClientFor>> | null = null;
  try {
    client = await imapClientFor(m);
    await client.connect();
    const lock = await client.getMailboxLock(m.folder || 'INBOX');
    lock.release();
  } catch (err) {
    result.imap = err instanceof Error ? err.message : String(err);
  } finally {
    await client?.logout().catch(() => undefined);
  }
  if (m.smtp?.host) {
    const nodemailer = (await import('nodemailer')).default;
    try {
      await nodemailer.createTransport({ host: m.smtp.host, port: m.smtp.port, secure: m.smtp.secure !== false, auth: await smtpAuthFor(m) }).verify();
      result.smtp = 'ok';
    } catch (err) {
      result.smtp = err instanceof Error ? err.message : String(err);
    }
  }
  return { ok: result.imap === 'ok' && (result.smtp === null || result.smtp === 'ok'), ...result };
}

/** Check the mailbox for new mail now. */
export async function checkMailboxNow(workspaceId: string | null | undefined, id: string) {
  return checkMailbox(await loadWithSecrets(workspaceId, id));
}
