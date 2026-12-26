import type { AttendanceRequest } from '../../lib/api';

/** Helpers for attendance corrections and work from home (AUT-183). */

export const REQUEST_TONE = { pending: 'amber', approved: 'green', rejected: 'red', cancelled: 'slate' } as const;

const day = (d: string) => new Date(d).toLocaleDateString(undefined, { timeZone: 'UTC', day: 'numeric', month: 'short' });

/** "3 Dec" or "3 Dec – 6 Dec (4 days)". */
export function datesText(dates: string[]): string {
  if (!dates.length) return '—';
  if (dates.length === 1) return day(dates[0]);
  return `${day(dates[0])} – ${day(dates[dates.length - 1])} (${dates.length} days)`;
}

/** What was asked for, in words. */
export function requestText(r: Pick<AttendanceRequest, 'kind' | 'status' | 'inTime' | 'outTime'>): string {
  if (r.kind === 'wfh') return 'Work from home';
  const times = r.inTime && r.outTime ? `, ${r.inTime}–${r.outTime}` : r.inTime ? `, in at ${r.inTime}` : r.outTime ? `, out at ${r.outTime}` : '';
  return `Correct to ${r.status.replace('_', ' ')}${times}`;
}

/** Client-side check before sending; null when it looks fine. */
export function draftProblem(d: { kind: 'correction' | 'wfh'; date: string; from: string; to: string; inTime: string; outTime: string; reason: string }): string | null {
  if (d.kind === 'correction' && !d.date) return 'Choose the day';
  if (d.kind === 'wfh' && !d.from) return 'Choose the first day';
  if (d.kind === 'wfh' && d.to && d.to < d.from) return 'The last day must be on or after the first';
  if (d.inTime && d.outTime && d.outTime <= d.inTime) return 'The out time must be after the in time';
  if (d.reason.trim().length < 3) return 'Say why';
  return null;
}
