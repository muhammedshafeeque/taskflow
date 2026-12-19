import { useEffect, useState } from 'react';
import { resourcesApi, type ResourceAllocation, type ResourceOptions, type ResourceSettingsRow } from '../../lib/api';

export const DAY_MS = 24 * 60 * 60 * 1000;

export function todayKey(): string {
  return new Date().toLocaleDateString('en-CA');
}

export function addDaysKey(key: string, n: number): string {
  return new Date(new Date(`${key.slice(0, 10)}T00:00:00Z`).getTime() + n * DAY_MS).toISOString().slice(0, 10);
}

export function diffDaysKey(a: string, b: string): number {
  return Math.round((new Date(`${b.slice(0, 10)}T00:00:00Z`).getTime() - new Date(`${a.slice(0, 10)}T00:00:00Z`).getTime()) / DAY_MS);
}

export function toInputDate(v?: string | null): string {
  if (!v) return '';
  return String(v).slice(0, 10);
}

export function fmtDate(v?: string | null, opts: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short', year: 'numeric' }): string {
  if (!v) return '—';
  return new Date(`${String(v).slice(0, 10)}T00:00:00Z`).toLocaleDateString(undefined, { timeZone: 'UTC', ...opts });
}

export function fmtShort(v?: string | null): string {
  return fmtDate(v, { day: 'numeric', month: 'short' });
}

export function relDays(key: string | null | undefined, today = todayKey()): string {
  if (!key) return '';
  const d = diffDaysKey(today, key);
  if (d === 0) return 'today';
  if (d === 1) return 'tomorrow';
  if (d === -1) return 'yesterday';
  return d > 0 ? `in ${d} days` : `${-d} days ago`;
}

/** Monday on or before a day key. */
export function weekStartKey(key: string): string {
  const dow = new Date(`${key}T00:00:00Z`).getUTCDay();
  return addDaysKey(key, -((dow + 6) % 7));
}

export type Ref = { _id?: string; name?: string; key?: string; email?: string; title?: string } | string | null | undefined;

export function refName(ref: Ref, withKey = true): string {
  if (!ref) return '—';
  if (typeof ref === 'string') return ref;
  if (ref.key && withKey) return ref.name ? `${ref.key} · ${ref.name}` : ref.key;
  return ref.name ?? ref.title ?? ref.email ?? '—';
}

export function refKey(ref: Ref): string {
  if (!ref) return '';
  if (typeof ref === 'string') return ref;
  return ref._id ?? '';
}

/** What a booking is for: its project, or the quotation it was reserved from (AUT-107). */
export function bookingName(a: Pick<ResourceAllocation, 'projectId' | 'quoteId'>, withKey = true): string {
  if (a.projectId) return refName(a.projectId as Ref, withKey);
  return a.quoteId ? `Quote: ${a.quoteId.title ?? 'deleted'}` : '—';
}

export function errorOf(res: unknown, fallback = 'Something went wrong'): string {
  return (res as { message?: string })?.message ?? fallback;
}

export type LoadLevel = 'none' | 'bench' | 'partial' | 'busy' | 'over';

export const DEFAULT_SETTINGS: ResourceSettingsRow = {
  defaultCapacityHoursPerWeek: 40,
  benchThresholdPct: 20,
  busyThresholdPct: 80,
  overAllocationPct: 100,
  forecastHorizonWeeks: 13,
  conflictLookaheadDays: 90,
  freeingSoonDays: 30,
  hoursPerStoryPoint: null,
  defaultTaskHours: null,
  includePendingStageEstimates: true,
  includeLoggedTime: true,
  includeCalendarEvents: true,
};

export function loadLevel(pct: number, s: Pick<ResourceSettingsRow, 'benchThresholdPct' | 'busyThresholdPct' | 'overAllocationPct'>): LoadLevel {
  if (pct <= 0) return 'none';
  if (pct > s.overAllocationPct) return 'over';
  if (pct >= s.busyThresholdPct) return 'busy';
  if (pct >= s.benchThresholdPct) return 'partial';
  return 'bench';
}

export const LEVEL_COLOR: Record<LoadLevel, string> = {
  none: 'var(--border-subtle)',
  bench: '#38bdf8',
  partial: '#22c55e',
  busy: '#f59e0b',
  over: '#ef4444',
};

export const LEVEL_LABEL: Record<LoadLevel, string> = {
  none: 'Unassigned',
  bench: 'Bench',
  partial: 'Partial',
  busy: 'Fully booked',
  over: 'Over-allocated',
};

export function teamColor(color?: string): string {
  return color || 'var(--accent)';
}

export const EMPTY_OPTIONS: ResourceOptions = { users: [], projects: [], demands: [], departments: [], settings: DEFAULT_SETTINGS };

export function useResourceOptions(token: string | null | undefined, workspaceKey = '') {
  const [options, setOptions] = useState<ResourceOptions>(EMPTY_OPTIONS);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!token) return;
    let stale = false;
    resourcesApi.options(token).then((res) => {
      if (!stale && res.success && res.data) setOptions({ ...EMPTY_OPTIONS, ...res.data, settings: { ...DEFAULT_SETTINGS, ...res.data.settings } });
    });
    return () => {
      stale = true;
    };
  }, [token, workspaceKey, tick]);
  return { options, reloadOptions: () => setTick((t) => t + 1) };
}

export interface AllocationDraft {
  id?: string;
  userId: string;
  projectId: string;
  percent: number;
  startDate: string;
  endDate: string;
  billable: boolean;
  softBooked: boolean;
  roleLabel: string;
  notes: string;
  demandId: string;
  /** Set for a reservation without a project: the project may stay empty. */
  quoteName?: string;
}

export function blankAllocation(overrides: Partial<AllocationDraft> = {}): AllocationDraft {
  return {
    userId: '',
    projectId: '',
    percent: 50,
    startDate: todayKey(),
    endDate: '',
    billable: true,
    softBooked: false,
    roleLabel: '',
    notes: '',
    demandId: '',
    ...overrides,
  };
}

export function draftFromAllocation(a: ResourceAllocation, copy = false): AllocationDraft {
  return {
    id: copy ? undefined : a._id,
    userId: refKey(a.userId as Ref),
    projectId: refKey(a.projectId as Ref),
    percent: a.percent,
    startDate: copy && a.endDate ? addDaysKey(toInputDate(a.endDate), 1) : toInputDate(a.startDate),
    endDate: copy ? '' : toInputDate(a.endDate),
    billable: a.billable,
    softBooked: a.softBooked,
    roleLabel: a.roleLabel ?? '',
    notes: a.notes ?? '',
    demandId: refKey(a.demandId as Ref),
    quoteName: !copy && !a.projectId && a.quoteId ? bookingName(a) : undefined,
  };
}
