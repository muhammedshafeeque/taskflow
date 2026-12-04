/** Pure rules for training records (AUT-64): where someone stands on a training. */
import { dayOf, probationEndFor } from './probation';

const DAY = 86_400_000;

export type TrainingStatus = 'done' | 'expiring' | 'expired' | 'to_do' | 'due_soon' | 'overdue';

/** Not (or no longer) covered by a valid completion. */
export const MISSING: TrainingStatus[] = ['to_do', 'due_soon', 'overdue', 'expired'];

/** The day a completion stops counting: N months after it, same day of month (or the month's last day). */
export function completionExpiry(completedOn: Date, validMonths: number): Date | null {
  return probationEndFor(completedOn, validMonths);
}

/** The day someone must have it done: dueDays after it reached them (or after they joined, if that is later). */
export function dueOnFor(since: Date, joinedDate: Date | null | undefined, dueDays: number): Date {
  const start = dayOf(joinedDate && joinedDate.getTime() > since.getTime() ? joinedDate : since);
  return new Date(start.getTime() + dueDays * DAY);
}

export function trainingStatus(
  input: { latest?: { expiresOn: Date | null } | null; dueOn: Date },
  today: Date,
  remindDays: number
): { status: TrainingStatus; date: Date | null; daysLeft: number | null } {
  const left = (d: Date) => Math.round((d.getTime() - today.getTime()) / DAY);
  if (input.latest) {
    const exp = input.latest.expiresOn;
    if (!exp) return { status: 'done', date: null, daysLeft: null };
    const l = left(exp);
    if (l < 0) return { status: 'expired', date: exp, daysLeft: l };
    return { status: l <= remindDays ? 'expiring' : 'done', date: exp, daysLeft: l };
  }
  const l = left(input.dueOn);
  if (l < 0) return { status: 'overdue', date: input.dueOn, daysLeft: l };
  return { status: l <= remindDays ? 'due_soon' : 'to_do', date: input.dueOn, daysLeft: l };
}

type AudienceRule = { everyone?: boolean; employeeIds?: unknown[]; levels?: string[]; departments?: string[] };

/** Whether a training's audience covers someone; team membership is checked by the caller (teamUserIds). */
export function coversEmployee(
  t: AudienceRule,
  e: { _id: unknown; level?: string | null; department?: string | null; userId?: unknown },
  teamUserIds: Set<string>
): boolean {
  if (t.everyone) return true;
  if ((t.employeeIds ?? []).some((id) => String(id) === String(e._id))) return true;
  const same = (a: string | null | undefined, list: string[] | undefined) => Boolean(a) && (list ?? []).some((x) => x.toLowerCase() === a!.toLowerCase());
  if (same(e.level, t.levels) || same(e.department, t.departments)) return true;
  return Boolean(e.userId) && teamUserIds.has(String(e.userId));
}
