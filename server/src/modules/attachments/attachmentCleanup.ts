/**
 * Removing attachment files (AUT-289). Deleting an attachment only marks it deleted, so it can be restored for
 * {@link ATTACHMENT_KEEP_DAYS} days. After that a scheduled job removes the file from storage and then the record,
 * unless another record still uses the same file. A one-off job finds files that no record mentions at all
 * (left behind before this change) and removes them.
 */
import mongoose from 'mongoose';
import path from 'path';
import { removeStoredObject, storageDrivers, type StorageDriver } from '../../services/storage';
import { Comment } from '../comments/comment.model';
import { DocPage } from '../docs/models/docPage.model';
import { Issue } from '../issues/issue.model';
import { IssueTrashRecord } from '../issues/trash/issueTrash.model';
import { Attachment } from './attachment.model';

export const ATTACHMENT_KEEP_DAYS = 30;
const DAY = 86_400_000;

/** The oldest deletion that can still be restored at `now`. */
export const restorableSince = (now = new Date()) => new Date(now.getTime() - ATTACHMENT_KEEP_DAYS * DAY);

/** The storage key in an `/api/uploads/<key>` url, or null for anything else. */
export function storageKeyOf(url: string): string | null {
  const m = /^\/api\/uploads\/([^/?#]+)$/.exec(url.trim());
  if (!m) return null;
  let key: string;
  try {
    key = decodeURIComponent(m[1]);
  } catch {
    return null;
  }
  return key && key === path.basename(key) && !key.includes('..') ? key : null;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** True when a record other than attachment `exceptId` still uses this file: another attachment, one in the issue trash, or a link in a description, comment or doc page. */
export async function isFileStillUsed(url: string, key: string, exceptId: unknown): Promise<boolean> {
  if (await Attachment.exists({ url, _id: { $ne: exceptId } })) return true;
  if (await IssueTrashRecord.exists({ kind: 'attachments', 'doc.url': url })) return true;
  const mention = new RegExp(`/api/uploads/(?:${escape(encodeURIComponent(key))}|${escape(key)})(?![A-Za-z0-9._~%-])`);
  return Boolean((await Issue.exists({ description: mention })) || (await Comment.exists({ body: mention })) || (await DocPage.exists({ content: mention })));
}

/** Daily: removes the file, then the record, of attachments deleted more than 30 days ago. Returns how many records went. */
export async function cleanupDeletedAttachments(now = new Date()): Promise<number> {
  const due = await Attachment.find({ deletedAt: { $type: 'date', $lte: restorableSince(now) } })
    .select('_id url')
    .limit(500)
    .lean();
  let removed = 0;
  for (const a of due) {
    const key = storageKeyOf(a.url);
    if (key && !(await isFileStillUsed(a.url, key, a._id))) {
      try {
        await removeStoredObject(key);
      } catch (err) {
        // Keep the record so the next run tries the file again.
        console.error(`[attachments] could not remove file ${key}:`, err);
        continue;
      }
    }
    await Attachment.deleteOne({ _id: a._id });
    removed++;
  }
  return removed;
}

// ── One-off: files no record mentions ───────────────────────────────────

export interface OrphanFile {
  key: string;
  size: number;
  backend: StorageDriver['name'];
  lastModified?: Date;
}

/** Every key-like token in a stored document: catches `/api/uploads/<key>` links and keys stored on their own. */
function tokensIn(doc: unknown, out: Set<string>) {
  for (const m of JSON.stringify(doc).matchAll(/[A-Za-z0-9._~%-]{5,}/g)) {
    out.add(m[0]);
    if (m[0].includes('%')) {
      try {
        out.add(decodeURIComponent(m[0]));
      } catch {
        // Not an escape; the raw token is enough.
      }
    }
  }
}

/**
 * Files in storage that no record in any collection mentions, older than `minAgeDays` (a file uploaded a moment ago
 * may not be attached yet). Reads every collection once, so run it by hand (`npm run clean-orphan-files`).
 */
export async function findOrphanFiles(opts: { minAgeDays?: number; now?: Date; drivers?: StorageDriver[] } = {}): Promise<OrphanFile[]> {
  const cutoff = (opts.now ?? new Date()).getTime() - (opts.minAgeDays ?? 7) * DAY;
  const files: OrphanFile[] = [];
  for (const driver of opts.drivers ?? storageDrivers()) {
    if (!driver.list) throw new Error(`The ${driver.name} storage backend cannot list its files`);
    for await (const f of driver.list()) {
      if (f.lastModified && f.lastModified.getTime() > cutoff) continue;
      files.push({ key: f.key, size: f.size, backend: driver.name, lastModified: f.lastModified });
    }
  }
  if (!files.length) return [];
  const mentioned = new Set<string>();
  const db = mongoose.connection.db;
  if (!db) throw new Error('Not connected to the database');
  for (const c of await db.listCollections({}, { nameOnly: true }).toArray()) {
    if (c.name.startsWith('system.')) continue;
    for await (const doc of db.collection(c.name).find({})) tokensIn(doc, mentioned);
  }
  return files.filter((f) => !mentioned.has(f.key));
}

/** Removes the given orphan files from the backend each was found in. */
export async function removeOrphanFiles(files: OrphanFile[], drivers: StorageDriver[] = storageDrivers()): Promise<number> {
  let removed = 0;
  for (const f of files) {
    const driver = drivers.find((d) => d.name === f.backend);
    if (!driver) continue;
    await driver.remove(f.key);
    removed++;
  }
  return removed;
}
