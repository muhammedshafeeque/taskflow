import mongoose from 'mongoose';
import { encryptSecret } from '../utils/secretCrypto';
import { splitPermissionOnce } from './splitPermission';
import { SupportMailbox } from '../modules/service-desk/models/supportMailbox.model';

/**
 * AUT-250: support mailboxes are set up per workspace in Service desk settings.
 * - Roles that manage service desk settings get the new `service.mailbox.manage` permission once.
 * - The server's SUPPORT_MAIL_* values become that workspace's first mailbox, once, so email keeps turning into
 *   tickets after the upgrade. After that the values are not read again and can be removed from .env.
 */
export async function migrateSupportMailboxIfNeeded(): Promise<void> {
  await splitPermissionOnce('service-mailbox-manage-v1', 'taskflow.service.settings.manage', 'taskflow.service.mailbox.manage');
  const e = process.env;
  if (e.SUPPORT_MAIL_ENABLED !== 'true') return;
  const workspaceId = e.SUPPORT_MAIL_WORKSPACE_ID?.trim() ?? '';
  const host = e.SUPPORT_MAIL_IMAP_HOST?.trim() ?? '';
  const user = e.SUPPORT_MAIL_USER?.trim().toLowerCase() ?? '';
  const pass = e.SUPPORT_MAIL_PASSWORD ?? '';
  if (!mongoose.Types.ObjectId.isValid(workspaceId) || !host || !user || !pass) return;
  if (await SupportMailbox.exists({ address: user })) return;
  await SupportMailbox.create({
    taskflowOrganizationId: new mongoose.Types.ObjectId(workspaceId),
    name: 'Support',
    address: user,
    imap: { host, port: Number(e.SUPPORT_MAIL_IMAP_PORT) || 993, secure: e.SUPPORT_MAIL_IMAP_SECURE !== 'false', user },
    passwordEnc: encryptSecret(pass),
    folder: e.SUPPORT_MAIL_FOLDER?.trim() || 'INBOX',
    intervalMinutes: Math.min(60, Math.max(1, Math.round((Number(e.SUPPORT_MAIL_POLL_MS) || 60_000) / 60_000))),
    defaultQueue: 'email',
    // Same as before: it was read by unread state, so start from unread messages.
    cursor: null,
  });
  console.log(`[migrate] support mailbox ${user} moved from server settings to the workspace (AUT-250)`);
}
