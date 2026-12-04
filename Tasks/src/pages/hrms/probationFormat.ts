import type { ProbationAction, ProbationState } from '../../lib/api';

/** Labels for probation (AUT-61). */

export const STATE_LABEL: Record<ProbationState, string> = {
  overdue: 'overdue',
  due_soon: 'ends soon',
  on_track: 'on probation',
  no_date: 'no end date',
};

export const STATE_TONE: Record<ProbationState, 'red' | 'amber' | 'blue' | 'slate'> = {
  overdue: 'red',
  due_soon: 'amber',
  on_track: 'blue',
  no_date: 'slate',
};

export const ACTION_TITLE: Record<ProbationAction, string> = {
  confirm: 'Confirm probation',
  extend: 'Extend probation',
  end: 'End employment',
};

/** "ends in 5 days", "ends today", "ended 3 days ago", "no end date". */
export function daysText(daysLeft: number | null): string {
  if (daysLeft === null) return 'no end date';
  if (daysLeft === 0) return 'ends today';
  if (daysLeft > 0) return `ends in ${daysLeft} day${daysLeft === 1 ? '' : 's'}`;
  return `ended ${-daysLeft} day${daysLeft === -1 ? '' : 's'} ago`;
}

/** A calendar day `offset` days from today, as a date input wants it. */
export function dayFromToday(offset = 0, now = new Date()): string {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** The default new end date for an extension: a month after the later of the current end and today. */
export function suggestedExtension(currentEnd: string | null, now = new Date()): string {
  const today = dayFromToday(0, now);
  const from = currentEnd && currentEnd.slice(0, 10) > today ? currentEnd.slice(0, 10) : today;
  const [y, m, d] = from.split('-').map(Number);
  const next = new Date(Date.UTC(y, m, Math.min(d, new Date(Date.UTC(y, m + 1, 0)).getUTCDate())));
  return next.toISOString().slice(0, 10);
}
