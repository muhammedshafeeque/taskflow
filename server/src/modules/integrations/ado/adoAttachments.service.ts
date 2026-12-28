import { UPLOAD_LIMITS, tooLargeMessage } from '../../../config/uploadLimits';
import path from 'path';
import {
  type AdoConnection,
  type AdoWorkItem,
  ADO_API_VERSION,
  adoAuthHeader,
} from './adoClient.service';
import * as attachmentsService from '../../attachments/attachments.service';
import { getStorage } from '../../../services/storage';

/** Attachments are held in memory while copied, so they follow the direct upload limit (AUT-254). */
const MAX_BYTES = UPLOAD_LIMITS.directMaxBytes;

function extractAttachmentId(url: string): string | null {
  const m = /\/attachments\/([^/?]+)/i.exec(url);
  return m ? m[1] : null;
}

function safeFilename(name: string): string {
  return name.replace(/[^\w.\-()+ ]/g, '_').replace(/\s+/g, '-').slice(0, 180) || 'attachment';
}

function guessMime(name: string, header?: string | null): string {
  if (header && header.includes('/')) return header.split(';')[0].trim();
  const ext = path.extname(name).toLowerCase();
  const map: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.pdf': 'application/pdf',
    '.txt': 'text/plain',
    '.csv': 'text/csv',
    '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xls': 'application/vnd.ms-excel',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.zip': 'application/zip',
    '.mp4': 'video/mp4',
  };
  return map[ext] ?? 'application/octet-stream';
}

/** An attachment that was not copied, and why (AUT-254: reported in the sync result instead of dropped silently). */
export type SkippedAttachment = { name: string; reason: string };

export async function syncAdoAttachmentsToIssue(
  issueId: string,
  item: AdoWorkItem,
  conn: AdoConnection,
  uploadedByUserId: string,
  skipped?: SkippedAttachment[]
): Promise<number> {
  const rels = item.relations ?? [];
  const attached = rels.filter((r) => r.rel === 'AttachedFile');
  if (attached.length === 0) return 0;

  let imported = 0;
  const skip = (name: string, reason: string) => skipped?.push({ name, reason });

  for (const rel of attached) {
    const adoAttachmentId = extractAttachmentId(rel.url);
    if (!adoAttachmentId) continue;

    const attrs = (rel as { attributes?: Record<string, unknown> }).attributes ?? {};
    const originalName =
      String(attrs.name ?? `attachment-${adoAttachmentId}`).trim() || `attachment-${adoAttachmentId}`;
    const resourceSize = typeof attrs.resourceSize === 'number' ? attrs.resourceSize : undefined;
    if (resourceSize != null && resourceSize > MAX_BYTES) {
      skip(originalName, tooLargeMessage(MAX_BYTES));
      continue;
    }

    try {
      const baseUrl = rel.url.split('?')[0];
      const downloadUrl = `${baseUrl}?api-version=${ADO_API_VERSION}`;

      const res = await fetch(downloadUrl, { headers: adoAuthHeader(conn.pat) });
      if (!res.ok) {
        skip(originalName, `Azure DevOps answered ${res.status}`);
        continue;
      }

      const buffer = Buffer.from(await res.arrayBuffer());
      if (buffer.length === 0 || buffer.length > MAX_BYTES) {
        skip(originalName, buffer.length ? tooLargeMessage(MAX_BYTES) : 'The file is empty');
        continue;
      }

      const mimeType = guessMime(originalName, res.headers.get('content-type'));
      const ext = path.extname(originalName);
      const base = path.basename(originalName, ext);
      const diskName = `${Date.now()}-ado-${adoAttachmentId.slice(0, 8)}-${safeFilename(base)}${ext}`;
      await getStorage().put(diskName, buffer, mimeType);

      const publicPath = `/api/uploads/${encodeURIComponent(diskName)}`;
      const added = await attachmentsService.createFromAdoSync(issueId, uploadedByUserId, {
        url: publicPath,
        originalName,
        mimeType,
        size: buffer.length,
        adoAttachmentId,
      });
      if (added) imported++;
    } catch (err) {
      skip(originalName, err instanceof Error ? err.message.slice(0, 200) : 'Could not copy it');
    }
  }

  return imported;
}
