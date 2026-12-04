import type { DocumentExpiry, EmployeeDocument, EmployeeDocumentStatus } from '../../lib/api';

/** Labels for employee documents (AUT-63). */

type Tone = 'red' | 'amber' | 'blue' | 'slate' | 'green';

export const STATUS_LABEL: Record<EmployeeDocumentStatus, string> = { requested: 'requested', submitted: 'to check', verified: 'verified' };
export const STATUS_TONE: Record<EmployeeDocumentStatus, Tone> = { requested: 'slate', submitted: 'amber', verified: 'green' };
export const EXPIRY_TONE: Record<DocumentExpiry, Tone> = { none: 'slate', valid: 'blue', expiring: 'amber', expired: 'red' };

/** The pill for a document: expiry matters most once it is verified. */
export function documentPill(d: Pick<EmployeeDocument, 'status' | 'expiry'>): { label: string; tone: Tone } {
  if (d.expiry === 'expired') return { label: 'expired', tone: 'red' };
  if (d.status !== 'verified') return { label: STATUS_LABEL[d.status], tone: STATUS_TONE[d.status] };
  if (d.expiry === 'expiring') return { label: 'expires soon', tone: 'amber' };
  return { label: 'verified', tone: 'green' };
}

export const docName = (d: Pick<EmployeeDocument, 'type' | 'title'>) => (d.title ? `${d.title} (${d.type})` : d.type);

/** "expires 2027-03-01 · in 87 days", "expired 2026-11-30", "no expiry". */
export function expiryText(expiresOn: string | null | undefined, today = new Date()): string {
  if (!expiresOn) return 'no expiry';
  const day = expiresOn.slice(0, 10);
  const start = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  const left = Math.round((Date.parse(`${day}T00:00:00Z`) - start) / 86_400_000);
  if (left < 0) return `expired ${day}`;
  if (left === 0) return `expires today`;
  return `expires ${day} · in ${left} day${left === 1 ? '' : 's'}`;
}

export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
