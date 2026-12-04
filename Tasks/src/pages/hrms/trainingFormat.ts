import type { Training, TrainingStatus } from '../../lib/api';

/** Labels for training records (AUT-64). */

type Tone = 'red' | 'amber' | 'blue' | 'slate' | 'green';

export const TRAINING_STATUS_LABEL: Record<TrainingStatus, string> = {
  done: 'done',
  expiring: 'expires soon',
  expired: 'expired',
  to_do: 'to do',
  due_soon: 'due soon',
  overdue: 'overdue',
};

export const TRAINING_STATUS_TONE: Record<TrainingStatus, Tone> = {
  done: 'green',
  expiring: 'amber',
  expired: 'red',
  to_do: 'slate',
  due_soon: 'amber',
  overdue: 'red',
};

/** "valid 12 months" / "does not expire". */
export const validityText = (months: number) => (months > 0 ? `valid ${months} month${months === 1 ? '' : 's'}` : 'does not expire');

/** "Everyone", or "Engineering · Lead · 2 teams · 3 people". */
export function audienceText(t: Pick<Training, 'everyone' | 'teamIds' | 'levels' | 'departments' | 'employeeIds'>): string {
  if (t.everyone) return 'Everyone';
  const parts = [
    ...t.departments,
    ...t.levels,
    ...(t.teamIds.length ? [`${t.teamIds.length} team${t.teamIds.length === 1 ? '' : 's'}`] : []),
    ...(t.employeeIds.length ? [`${t.employeeIds.length} ${t.employeeIds.length === 1 ? 'person' : 'people'}`] : []),
  ];
  return parts.length ? parts.join(' · ') : 'Nobody yet';
}

/** "due 2026-12-20", "done · expires 2027-12-01", "overdue since 2026-11-30". */
export function statusDateText(status: TrainingStatus, date: string | null): string {
  const d = date ? date.slice(0, 10) : '';
  switch (status) {
    case 'done':
      return d ? `expires ${d}` : 'no expiry';
    case 'expiring':
      return `expires ${d}`;
    case 'expired':
      return `expired ${d}`;
    case 'overdue':
      return `was due ${d}`;
    default:
      return `due ${d}`;
  }
}
