/**
 * Upload size limits (AUT-254), from the server's public config at start, so a server change needs no new build.
 * Until it arrives, the server's defaults are used.
 */
const MB = 1024 * 1024;
let limits = { directMaxBytes: 50 * MB, maxBytes: 10240 * MB };

export function setUploadLimits(v: { directMaxBytes?: unknown; maxBytes?: unknown } | null | undefined) {
  const direct = Number(v?.directMaxBytes);
  const max = Number(v?.maxBytes);
  if (Number.isFinite(direct) && direct > 0 && Number.isFinite(max) && max >= direct) limits = { directMaxBytes: direct, maxBytes: max };
}

export const uploadLimits = () => limits;

export function sizeLabel(bytes: number): string {
  const mb = bytes / MB;
  if (mb >= 1024 && mb % 1024 === 0) return `${mb / 1024} GB`;
  return `${Math.round(mb * 10) / 10} MB`;
}

/** How a file goes up: in one request, in chunks, or not at all because it is too large. */
export function uploadRoute(size: number): 'direct' | 'chunked' | 'too_large' {
  if (size > limits.maxBytes) return 'too_large';
  return size > limits.directMaxBytes ? 'chunked' : 'direct';
}

export const tooLargeMessage = () => `Files can be up to ${sizeLabel(limits.maxBytes)}`;
