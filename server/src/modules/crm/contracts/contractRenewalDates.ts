/**
 * Renewal key dates (AUT-139): the notice deadline is the renewal date (or, without one, the end date) less the
 * notice period. It is the last day the customer can cancel or renegotiate, so reminders and the renewal deal
 * are timed from it. Without a notice period it is the renewal date itself.
 */

const DAY = 24 * 60 * 60 * 1000;

type Dates = {
  renewalDate?: Date | string | null;
  endDate?: Date | string | null;
  noticePeriodDays?: number | null;
};

function utcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

/** The date the renewal is settled on: the renewal date, else the end date. */
export function renewalBaseOf(c: Dates): Date | null {
  const raw = c.renewalDate ?? c.endDate;
  if (!raw) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** The notice deadline, or null when the contract has no renewal or end date. */
export function noticeDeadlineOf(c: Dates): Date | null {
  const base = renewalBaseOf(c);
  if (!base) return null;
  const days = Math.max(0, Math.floor(Number(c.noticePeriodDays) || 0));
  return new Date(utcDay(base).getTime() - days * DAY);
}

export type KeyDates = {
  /** Only when the contract has a notice period. */
  noticeDeadline: Date | null;
  renewalDate: Date | null;
  endDate: Date | null;
  daysToNotice: number | null;
  daysToRenewal: number | null;
};

const daysUntil = (d: Date | null, now: Date) => (d ? Math.ceil((utcDay(d).getTime() - utcDay(now).getTime()) / DAY) : null);

export function keyDatesOf(c: Dates, now = new Date()): KeyDates {
  const hasNotice = Number(c.noticePeriodDays) > 0;
  const noticeDeadline = hasNotice ? noticeDeadlineOf(c) : null;
  const renewalDate = renewalBaseOf(c);
  const endDate = c.endDate ? new Date(c.endDate) : null;
  return {
    noticeDeadline,
    renewalDate,
    endDate,
    daysToNotice: daysUntil(noticeDeadline, now),
    daysToRenewal: daysUntil(renewalDate, now),
  };
}

export const DEFAULT_RENEWAL_REMINDER_DAYS = [30, 7, 1];

/** Reminder lead times: whole days from 0 to 365, largest first, no repeats; the default when none are usable. */
export function cleanReminderDays(raw: unknown): number[] {
  if (!Array.isArray(raw)) return DEFAULT_RENEWAL_REMINDER_DAYS;
  const days = [...new Set(raw.map((v) => Math.floor(Number(v))).filter((n) => Number.isFinite(n) && n >= 0 && n <= 365))].sort((a, b) => b - a);
  return days.length ? days.slice(0, 10) : DEFAULT_RENEWAL_REMINDER_DAYS;
}

/** Which reminder (in days before `date`) is due now, if any: the smallest lead time not yet passed. */
export function reminderBucket(date: Date, now: Date, leadDays: number[]): number | null {
  const daysLeft = (date.getTime() - now.getTime()) / DAY;
  if (daysLeft < -1) return null;
  const due = leadDays.filter((b) => daysLeft <= b);
  return due.length ? Math.min(...due) : null;
}

/** Value after the renewal uplift, to the cent. */
export function upliftedValue(value: number | null | undefined, upliftPercent: number | null | undefined): number {
  const v = Number(value) || 0;
  const pct = Number(upliftPercent) || 0;
  return Math.round(v * (1 + pct / 100) * 100) / 100;
}
