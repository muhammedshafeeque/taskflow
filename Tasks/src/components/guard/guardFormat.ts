import type { GuardAlertDetail, GuardArea, GuardLevel, GuardStatus } from '../../lib/api';

export const AREAS: Array<{ id: GuardArea; label: string }> = [
  { id: 'expenses', label: 'Expenses' },
  { id: 'payroll', label: 'Payroll' },
  { id: 'sales', label: 'Sales and billing' },
  { id: 'access', label: 'Access' },
];
export const LEVELS: Array<{ id: GuardLevel; label: string; bar: string; chip: string }> = [
  { id: 'high', label: 'High', bar: 'bg-rose-500', chip: 'bg-rose-500/15 text-rose-600 dark:text-rose-300' },
  { id: 'medium', label: 'Medium', bar: 'bg-amber-500', chip: 'bg-amber-500/15 text-amber-700 dark:text-amber-300' },
  { id: 'low', label: 'Low', bar: 'bg-slate-400', chip: 'bg-slate-500/15 text-[color:var(--text-muted)]' },
];
export const levelOf = (id: GuardLevel) => LEVELS.find((l) => l.id === id)!;
export const areaLabel = (id: GuardArea) => AREAS.find((a) => a.id === id)!.label;

export const STATUS_LABEL: Record<GuardStatus, string> = { open: 'To check', fine: 'Looks fine', case: 'Case open', closed: 'Case closed' };
export const ACTION_LABEL: Record<GuardAlertDetail['history'][number]['action'], string> = {
  found: 'Found',
  fine: 'Marked as fine',
  case: 'Case opened',
  closed: 'Case closed',
  reopened: 'Opened again',
  owner: 'Owner changed',
  note: 'Note',
};
export const when = (at: string) => new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
