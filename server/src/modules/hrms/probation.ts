/**
 * Probation dates (AUT-61), kept free of the database so they can be tested on their own. Days are calendar days
 * stored at UTC midnight, like every other HR date.
 */

const DAY = 86_400_000;

/** The calendar day of a date, at UTC midnight. */
export function dayOf(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

/**
 * When a probation of `months` that starts on `joined` ends: the same day of the month, `months` later, or the
 * month's last day when it is shorter (joined 31 August + 6 months = 28 or 29 February). 0 or less = no probation.
 */
export function probationEndFor(joined: Date, months: number): Date | null {
  if (!Number.isFinite(months) || months <= 0) return null;
  const start = dayOf(joined);
  const y = start.getUTCFullYear();
  const m = start.getUTCMonth() + Math.round(months);
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(start.getUTCDate(), lastDay)));
}

export type ProbationState = 'no_date' | 'on_track' | 'due_soon' | 'overdue';

/** Whole days from today to the end date: 0 on the last day, negative once it has passed. */
export function daysLeft(end: Date, today: Date): number {
  return Math.round((dayOf(end).getTime() - dayOf(today).getTime()) / DAY);
}

/** Due soon from `remindDays` before the end through the last day; overdue the day after. */
export function probationState(end: Date | null | undefined, today: Date, remindDays: number): ProbationState {
  if (!end) return 'no_date';
  const left = daysLeft(end, today);
  if (left < 0) return 'overdue';
  return left <= Math.max(0, remindDays) ? 'due_soon' : 'on_track';
}
