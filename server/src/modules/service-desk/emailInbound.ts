import crypto from 'crypto';
import mongoose from 'mongoose';
import { ImapFlow, type MessageStructureObject } from 'imapflow';
import type { Readable } from 'stream';
import { ServiceTicket } from './models/serviceTicket.model';
import { CrmContact } from '../crm/models/crmContact.model';
import { sendCustomerEmail } from '../../services/email.service';
import { emitWorkspaceEvent } from '../webhooks/workspaceEvents';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { finalizeNewTicket } from './desk.service';
import { recordCustomerReply } from './customerReply';
import { brandOf, type Brand } from '../core/brand';
import nodemailer from 'nodemailer';
import { applyEmailBrand } from '../../services/email.service';
import { decryptSecret } from '../../utils/secretCrypto';
import { mailboxAccessToken } from './mailboxOAuth';
import { usersWithPermission } from '../auth/usersWithPermission';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { SupportMailbox, SupportMailSeen, type ISupportMailbox } from './models/supportMailbox.model';

/**
 * Email → ticket (AUT-250: per workspace mailboxes, set up in Service desk settings). Each active mailbox is read
 * over IMAP on its own interval:
 *  - a new email opens a ticket in the mailbox's queue and, when switched on, gets an acknowledgement
 *  - a reply whose subject carries `[TKT-xxxxxxxx]` is added to that ticket, looked up only in the mailbox's own
 *    workspace
 *  - public agent replies on email tickets go back from the mailbox the ticket came in on (see `emailTicketReply`)
 * A message is read once: the mailbox keeps its last read position and the message ids it has read.
 */
const REF_RX = /\[TKT-([a-z0-9]{8})\]/i;
const MAX_BODY = 20_000;

export function ticketEmailSubject(subject: string, ref: string): string {
  return REF_RX.test(subject) ? subject : `${subject} [TKT-${ref}]`;
}

/** Drop quoted history so threaded replies only add the new text. */
export function stripQuotedReply(text: string): string {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const cut = lines.findIndex(
    (l) =>
      /^On .{5,200} wrote:\s*$/i.test(l.trim()) ||
      /^-{2,}\s*Original Message\s*-{2,}/i.test(l.trim()) ||
      /^From:\s.+/i.test(l.trim()) ||
      /^>/.test(l)
  );
  return (cut === -1 ? lines : lines.slice(0, cut)).join('\n').trim();
}

function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>|<\/p>|<\/div>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function findPart(node: MessageStructureObject | undefined, type: string): string | undefined {
  if (!node) return undefined;
  if (node.type?.toLowerCase() === type && node.disposition?.toLowerCase() !== 'attachment') return node.part ?? '1';
  for (const child of node.childNodes ?? []) {
    const hit = findPart(child, type);
    if (hit) return hit;
  }
  return undefined;
}

async function readStream(stream: Readable, max = MAX_BODY * 4): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > max) break;
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function asHtml(text: string): string {
  return `<div style="font-family:Arial,sans-serif;font-size:14px;white-space:pre-wrap">${escapeHtml(text)}</div>`;
}

type MailboxWithSecrets = ISupportMailbox & { passwordEnc?: string; smtpPasswordEnc?: string; oauthRefreshEnc?: string };
const SECRETS = '+passwordEnc +smtpPasswordEnc +oauthRefreshEnc';

function secretOf(v?: string): string {
  if (!v) return '';
  try {
    return decryptSecret(v);
  } catch {
    return '';
  }
}

/** Send to a customer from the mailbox itself when it has an outgoing server, otherwise from the server's sender. */
async function sendFromMailbox(mailbox: MailboxWithSecrets | null, to: string, subject: string, html: string, brand: Brand): Promise<void> {
  if (!mailbox?.smtp?.host) {
    await sendCustomerEmail(to, subject, html, undefined, brand);
    return;
  }
  const transport = nodemailer.createTransport({
    host: mailbox.smtp.host,
    port: mailbox.smtp.port || 465,
    secure: mailbox.smtp.secure !== false,
    auth: await smtpAuthFor(mailbox),
  });
  const name = (mailbox.displayName || brand.name || '').replace(/"/g, '');
  await transport.sendMail({ from: name ? `"${name}" <${mailbox.address}>` : mailbox.address, to, subject, html: applyEmailBrand(html, brand) });
}

/** Email the requester when an agent posts a public reply on an email-sourced ticket. */
export async function emailTicketReply(ticket: {
  taskflowOrganizationId?: unknown;
  subject: string;
  requesterEmail?: string;
  emailRef?: string;
  source?: string;
  mailboxId?: unknown;
}, body: string, agentName?: string): Promise<void> {
  if (ticket.source !== 'email' || !ticket.requesterEmail || !ticket.emailRef) return;
  // The mailbox the ticket came in on, if it still belongs to the ticket's workspace.
  const mailbox = ticket.mailboxId
    ? await SupportMailbox.findOne({ _id: ticket.mailboxId, taskflowOrganizationId: ticket.taskflowOrganizationId }).select(SECRETS).lean<MailboxWithSecrets>()
    : null;
  await sendFromMailbox(
    mailbox,
    ticket.requesterEmail,
    ticketEmailSubject(`Re: ${ticket.subject}`, ticket.emailRef),
    asHtml(`${body}\n\n— ${agentName ?? 'Support team'}\n\nReply to this email to add to your ticket.`),
    await brandOf(ticket.taskflowOrganizationId)
  );
}

export type InboundMessage = { subject: string; fromEmail: string; fromName?: string; text: string; autoReply: boolean };

/** Turn one email into a new ticket or a reply on an existing one, inside the mailbox's own workspace. */
export async function handleMessage(mailbox: MailboxWithSecrets, msg: InboundMessage): Promise<'ignored' | 'reply' | 'ticket'> {
  const own = [mailbox.address, mailbox.imap.user].filter(Boolean).map((a) => String(a).toLowerCase());
  if (msg.autoReply || !msg.fromEmail || own.includes(msg.fromEmail)) return 'ignored';
  const orgOid = mailbox.taskflowOrganizationId;

  const ref = msg.subject.match(REF_RX)?.[1]?.toLowerCase();
  if (ref) {
    // Only this workspace's tickets: a reference to another company's ticket opens a new ticket here instead.
    const ticket = await ServiceTicket.findOne({ taskflowOrganizationId: orgOid, emailRef: ref });
    if (ticket) {
      const body = stripQuotedReply(msg.text).slice(0, MAX_BODY) || '(empty reply)';
      await recordCustomerReply(ticket, { authorName: msg.fromName || msg.fromEmail, author: msg.fromEmail, body });
      return 'reply';
    }
  }

  const contact = await CrmContact.findOne({ taskflowOrganizationId: orgOid, email: msg.fromEmail }).select('_id').lean();
  const emailRef = crypto.randomBytes(4).toString('hex');
  const subject = msg.subject.replace(REF_RX, '').trim() || '(no subject)';
  const ticket = await ServiceTicket.create({
    taskflowOrganizationId: orgOid,
    subject: subject.slice(0, 300),
    description: msg.text.slice(0, MAX_BODY),
    status: 'open',
    priority: mailbox.defaultPriority || 'medium',
    queue: mailbox.defaultQueue || 'email',
    source: 'email',
    contactId: contact?._id,
    requesterEmail: msg.fromEmail,
    requesterName: msg.fromName,
    emailRef,
    mailboxId: mailbox._id,
  });
  // Item keys, asset tags and hostnames named in the email become the ticket's affected items (AUT-208).
  try {
    const { affectedFromText, noteTicketOnItems } = await import('../assets/cmdb/cmdbTickets');
    const found = await affectedFromText(orgOid, `${subject}\n${msg.text.slice(0, 5000)}`);
    if (found.affectedCiIds.length || found.affectedAssetIds.length) {
      await ServiceTicket.updateOne({ _id: ticket._id }, { $set: { ...(found.affectedCiIds.length ? { affectedCiIds: found.affectedCiIds } : {}), ...(found.affectedAssetIds.length ? { affectedAssetIds: found.affectedAssetIds } : {}) } });
      await noteTicketOnItems(orgOid, ticket, found.affectedCiIds);
    }
  } catch (err) {
    console.error('[email→ticket] affected items', err);
  }
  await finalizeNewTicket(String(ticket._id));
  emitWorkspaceEvent(String(orgOid), 'ticket.created', { ticketId: String(ticket._id), subject: ticket.subject, source: 'email' });

  if (mailbox.acknowledge !== false) {
    await sendFromMailbox(
      mailbox,
      msg.fromEmail,
      ticketEmailSubject(`We received your request: ${subject}`, emailRef),
      asHtml(`Hi ${msg.fromName?.split(' ')[0] || 'there'},\n\nThanks for reaching out — we've opened ticket TKT-${emailRef} and will get back to you soon. Reply to this email to add details.\n\n— Support team`),
      await brandOf(orgOid)
    ).catch((err) => console.error('[email→ticket] acknowledgement failed', err));
  }

  const admins = await OrganizationMember.find({ organization: orgOid, role: 'org_admin', status: 'active' }).select('user').lean();
  for (const a of admins) {
    void notifyUser({
      userId: String(a.user),
      eventKey: 'system_alert',
      title: `New email ticket: ${subject}`,
      body: `From ${msg.fromEmail} to ${mailbox.address}`,
      link: `/service/tickets?ticket=${ticket._id}`,
    }).catch(() => undefined);
  }
  return 'ticket';
}

/** Sign-in for the outgoing server: the password, or a fresh Microsoft or Google access token (AUT-358). */
export async function smtpAuthFor(mailbox: MailboxWithSecrets) {
  const user = mailbox.smtp?.user || mailbox.imap.user || mailbox.address;
  if (mailbox.authType === 'oauth') return { type: 'OAuth2' as const, user, accessToken: await mailboxAccessToken(mailbox) };
  return { user, pass: secretOf(mailbox.smtpPasswordEnc) || secretOf(mailbox.passwordEnc) };
}

export async function imapClientFor(mailbox: MailboxWithSecrets): Promise<ImapFlow> {
  const user = mailbox.imap.user || mailbox.address;
  return new ImapFlow({
    host: mailbox.imap.host,
    port: mailbox.imap.port || 993,
    secure: mailbox.imap.secure !== false,
    auth: mailbox.authType === 'oauth' ? { user, accessToken: await mailboxAccessToken(mailbox) } : { user, pass: secretOf(mailbox.passwordEnc) },
    logger: false,
  });
}

/** Most messages read in one check, so one busy mailbox can't hold up the rest. */
const BATCH = 50;

/**
 * Read one mailbox: messages after its last read position (or unread ones on its first check, or when the server
 * renumbered the folder). Throws when the server can't be reached or refuses the sign-in.
 */
export async function pollMailbox(mailbox: MailboxWithSecrets): Promise<number> {
  const client = await imapClientFor(mailbox);
  let processed = 0;
  try {
    await client.connect();
    const lock = await client.getMailboxLock(mailbox.folder || 'INBOX');
    try {
      const status = client.mailbox && typeof client.mailbox === 'object' ? client.mailbox : null;
      const validity = String(status?.uidValidity ?? '');
      const sameFolder = mailbox.cursor && mailbox.cursor.uidValidity === validity;
      const after = sameFolder ? mailbox.cursor!.lastUid : 0;
      const found = (await client.search(after ? { uid: `${after + 1}:*` } : { seen: false }, { uid: true })) || [];
      const uids = found.filter((u) => u > after).sort((a, b) => a - b).slice(0, BATCH);
      let lastUid = after;
      for (const uid of uids) {
        lastUid = Math.max(lastUid, uid);
        const m = await client.fetchOne(String(uid), { envelope: true, bodyStructure: true, headers: ['auto-submitted', 'x-autoreply', 'precedence'] }, { uid: true });
        if (!m) continue;
        const messageId = (m.envelope?.messageId || `uid:${validity}:${uid}`).slice(0, 500);
        // Read once, even if the folder is renumbered or the message is copied back in.
        const fresh = await SupportMailSeen.updateOne({ mailboxId: mailbox._id, messageId }, { $setOnInsert: { at: new Date() } }, { upsert: true });
        if (!fresh.upsertedCount) continue;
        const headers = m.headers?.toString('utf8').toLowerCase() ?? '';
        const autoReply = /auto-submitted:\s*auto-|x-autoreply:|precedence:\s*(bulk|auto_reply|list)/.test(headers);
        const from = m.envelope?.from?.[0];
        const plainPart = findPart(m.bodyStructure, 'text/plain');
        const htmlPart = plainPart ? undefined : findPart(m.bodyStructure, 'text/html');
        let text = '';
        const part = plainPart ?? htmlPart;
        if (part) {
          const dl = await client.download(String(uid), part, { uid: true, maxBytes: MAX_BODY * 4 });
          text = await readStream(dl.content);
          if (htmlPart) text = htmlToText(text);
        }
        try {
          await handleMessage(mailbox, {
            subject: m.envelope?.subject ?? '',
            fromEmail: String(from?.address ?? '').toLowerCase(),
            fromName: from?.name || undefined,
            text: text.trim(),
            autoReply,
          });
          processed++;
        } catch (err) {
          // One bad email doesn't stop the rest; it is not retried.
          console.error('[email→ticket] message failed', mailbox.address, err instanceof Error ? err.message : err);
        } finally {
          await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true }).catch(() => undefined);
        }
      }
      await SupportMailbox.updateOne({ _id: mailbox._id }, { $set: { cursor: { uidValidity: validity, lastUid } } });
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => undefined);
  }
  return processed;
}

/** After this many failed checks in a row a mailbox pauses and its admins are told. */
export const PAUSE_AFTER = 5;
const MAILBOX_MANAGE = TASK_FLOW_PERMISSIONS.TASKFLOW.SERVICE.MAILBOX.MANAGE;

async function noteFailure(mailbox: MailboxWithSecrets, err: unknown) {
  const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
  const failures = (mailbox.failures ?? 0) + 1;
  const pause = failures >= PAUSE_AFTER;
  await SupportMailbox.updateOne({ _id: mailbox._id }, { $set: { lastError: message, failures, ...(pause ? { pausedAt: new Date() } : {}) } });
  if (!pause) return;
  const people = await usersWithPermission(MAILBOX_MANAGE, String(mailbox.taskflowOrganizationId)).catch(() => [] as string[]);
  await Promise.all(
    people.map((userId) =>
      notifyUser({
        userId,
        eventKey: 'system_alert',
        title: `Support mailbox ${mailbox.address} is paused`,
        body: `It failed ${failures} times in a row: ${message}. Check it in Service desk settings; saving it again resumes it.`,
        link: '/service/settings',
      }).catch(() => undefined)
    )
  );
}

/** Check one mailbox now and record the outcome on it. */
export async function checkMailbox(mailbox: MailboxWithSecrets): Promise<{ ok: boolean; processed: number; error?: string }> {
  await SupportMailbox.updateOne({ _id: mailbox._id }, { $set: { lastCheckAt: new Date() } });
  try {
    const processed = await pollMailbox(mailbox);
    await SupportMailbox.updateOne({ _id: mailbox._id }, { $set: { lastSuccessAt: new Date(), lastError: null, failures: 0 } });
    return { ok: true, processed };
  } catch (err) {
    await noteFailure(mailbox, err);
    return { ok: false, processed: 0, error: err instanceof Error ? err.message : String(err) };
  }
}

const CONCURRENCY = 3;
let running = false;

/** Scheduler: check every active, unpaused mailbox that is due, a few at a time. */
export async function pollAllMailboxes(now = new Date()): Promise<number> {
  if (running) return 0;
  running = true;
  try {
    const all = await SupportMailbox.find({ active: true, pausedAt: null }).select(SECRETS).lean<MailboxWithSecrets[]>();
    const due = all.filter((m) => !m.lastCheckAt || now.getTime() - new Date(m.lastCheckAt).getTime() >= (m.intervalMinutes || 1) * 60_000 - 5_000);
    let total = 0;
    for (let i = 0; i < due.length; i += CONCURRENCY) {
      const results = await Promise.all(due.slice(i, i + CONCURRENCY).map((m) => checkMailbox(m)));
      total += results.reduce((n, r) => n + r.processed, 0);
    }
    return total;
  } finally {
    running = false;
  }
}

/** Starts the mailbox checks. SUPPORT_MAIL_POLLER=off switches them off on this server (e.g. a second instance). */
export function startSupportMailPoller(): void {
  if (process.env.SUPPORT_MAIL_POLLER === 'off') return;
  setTimeout(() => void pollAllMailboxes().catch((e) => console.error('[email→ticket]', e)), 20_000);
  setInterval(() => void pollAllMailboxes().catch((e) => console.error('[email→ticket]', e)), 60_000);
}
