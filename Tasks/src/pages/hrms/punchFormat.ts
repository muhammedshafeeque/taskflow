import type { PunchFlag } from '../../lib/api';

/** Helpers for the clock and punch screens (AUT-58). */

export const FLAG_LABEL: Record<PunchFlag, string> = { late: 'Late', early: 'Left early', missing_out: 'No clock-out', missing_in: 'No clock-in' };
export const FLAG_TONE: Record<PunchFlag, 'amber' | 'red'> = { late: 'amber', early: 'amber', missing_out: 'red', missing_in: 'red' };
export const SOURCE_LABEL = { self: 'Me', device: 'Device', hr: 'HR' } as const;

export function minutesText(m?: number | null): string {
  if (!m) return '0m';
  const h = Math.floor(m / 60);
  const r = Math.round(m % 60);
  return h && r ? `${h}h ${r}m` : h ? `${h}h` : `${r}m`;
}

/** Time of day of an instant in a zone, "09:05". */
export function clockTime(iso: string | null | undefined, timeZone?: string): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', ...(timeZone ? { timeZone } : {}) });
}

/** "2026-12-02T09:05" for a datetime-local input, from an instant in a zone. */
export function localInputValue(iso: string, timeZone?: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
      .formatToParts(new Date(iso))
      .map((p) => [p.type, p.value])
  );
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

export const dayLong = (d?: string | null) => (d ? new Date(d).toLocaleDateString(undefined, { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' }) : '—');
