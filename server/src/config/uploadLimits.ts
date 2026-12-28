/**
 * Upload size limits (AUT-254), set once on the server and sent to the browser with the public config, so changing
 * them needs no new build of the web app.
 * - UPLOAD_DIRECT_MAX_MB (default 50): files up to this size are sent in one request; larger ones go in chunks.
 *   Server-side copies that hold a whole file in memory (Azure DevOps attachments, PA files) use it too.
 * - UPLOAD_MAX_MB (default 10240): the largest file at all. It can't be smaller than the direct limit.
 * The web server in front (nginx's client_max_body_size) must allow at least the direct limit.
 */
const MB = 1024 * 1024;

export type UploadLimits = { directMaxBytes: number; maxBytes: number };

/** Problems with the two settings, in words; empty when they are fine. */
export function uploadLimitProblems(src: Record<string, string | undefined> = process.env): string[] {
  const out: string[] = [];
  for (const key of ['UPLOAD_DIRECT_MAX_MB', 'UPLOAD_MAX_MB']) {
    const raw = src[key]?.trim();
    if (raw && !(/^\d+$/.test(raw) && Number(raw) >= 1)) out.push(`${key} must be a whole number of megabytes, 1 or more (it is "${raw}")`);
  }
  if (!out.length) {
    const { directMaxBytes, maxBytes } = readUploadLimits(src);
    if (maxBytes < directMaxBytes) out.push(`UPLOAD_MAX_MB (${maxBytes / MB}) can't be smaller than UPLOAD_DIRECT_MAX_MB (${directMaxBytes / MB})`);
  }
  return out;
}

export function readUploadLimits(src: Record<string, string | undefined> = process.env): UploadLimits {
  const mb = (key: string, fallback: number) => {
    const raw = src[key]?.trim();
    return raw && /^\d+$/.test(raw) && Number(raw) >= 1 ? Number(raw) : fallback;
  };
  return { directMaxBytes: mb('UPLOAD_DIRECT_MAX_MB', 50) * MB, maxBytes: mb('UPLOAD_MAX_MB', 10240) * MB };
}

/** Read once at start; validateRuntimeConfig refuses bad values. */
export const UPLOAD_LIMITS: UploadLimits = readUploadLimits();

/** "50 MB", "10 GB". */
export function sizeLabel(bytes: number): string {
  if (bytes < MB) return bytes < 1024 ? `${bytes} bytes` : `${Math.round(bytes / 1024)} KB`;
  const mb = bytes / MB;
  if (mb >= 1024 && mb % 1024 === 0) return `${mb / 1024} GB`;
  return `${Math.round(mb * 10) / 10} MB`;
}

export const tooLargeMessage = (limitBytes: number) => `Files can be up to ${sizeLabel(limitBytes)}`;
