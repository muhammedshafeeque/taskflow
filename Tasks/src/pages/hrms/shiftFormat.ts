import type { HrmsRosterCell, HrmsShift } from '../../lib/api';

/** Helpers for the shift and roster screens (AUT-56). Days are YYYY-MM-DD, as HR stores them (UTC midnight). */

export const WEEKDAYS_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
/** Monday first, as rosters are read. */
export const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];
export const SHIFT_COLORS = ['#2563eb', '#059669', '#d97706', '#7c3aed', '#db2777', '#0891b2', '#65a30d', '#dc2626'];
export const SHIFT_PERMISSION = 'taskflow.hr.shift.manage';

const DAY = 86_400_000;
const at = (ymd: string) => new Date(`${ymd.slice(0, 10)}T00:00:00Z`);

export const todayYmd = () => new Date().toLocaleDateString('en-CA');
export const addDays = (ymd: string, n: number) => new Date(at(ymd).getTime() + n * DAY).toISOString().slice(0, 10);
/** The Monday of the week holding this day. */
export const mondayOf = (ymd: string) => addDays(ymd, -((at(ymd).getUTCDay() + 6) % 7));
export const weekdayOf = (ymd: string) => at(ymd).getUTCDay();

export function dayHeading(ymd: string): { weekday: string; date: string } {
  const d = at(ymd);
  return { weekday: WEEKDAYS_SHORT[d.getUTCDay()], date: d.toLocaleDateString(undefined, { timeZone: 'UTC', day: 'numeric', month: 'short' }) };
}

export const longDay = (ymd?: string | null) =>
  ymd ? at(ymd).toLocaleDateString(undefined, { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }) : '—';

export function rangeLabel(from: string, days: number): string {
  const to = addDays(from, days - 1);
  const f = at(from);
  const t = at(to);
  const opts: Intl.DateTimeFormatOptions = { timeZone: 'UTC', day: 'numeric', month: 'short' };
  return `${f.toLocaleDateString(undefined, opts)} – ${t.toLocaleDateString(undefined, { ...opts, year: 'numeric' })}`;
}

export function minutesBetween(start: string, end: string): number {
  const m = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  let span = m(end) - m(start);
  if (span <= 0) span += 24 * 60;
  return span;
}

export function hoursLabel(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

export const timeRange = (s: Pick<HrmsShift, 'startTime' | 'endTime'>) => `${s.startTime}–${s.endTime}${s.endTime <= s.startTime ? ' (+1)' : ''}`;

/** "Mon–Fri", "Sun–Thu", or a list when the days are not in a row. */
export function workingDaysLabel(days: number[]): string {
  const set = new Set(days);
  if (set.size === 7) return 'Every day';
  if (!set.size) return 'No days';
  const ordered = WEEK_ORDER.filter((d) => set.has(d));
  // Find a run in the circular week that covers every chosen day.
  for (let start = 0; start < 7; start++) {
    const run = Array.from({ length: set.size }, (_, i) => (start + i) % 7);
    if (run.every((d) => set.has(d)) && set.size > 2) return `${WEEKDAYS_SHORT[run[0]]}–${WEEKDAYS_SHORT[run[run.length - 1]]}`;
  }
  return ordered.map((d) => WEEKDAYS_SHORT[d]).join(', ');
}

export const colorOf = (shift: Pick<HrmsShift, '_id' | 'color'> | undefined, index = 0) => shift?.color || SHIFT_COLORS[index % SHIFT_COLORS.length];

/** What a roster cell says, in words, for titles and screen readers. */
export function cellText(cell: HrmsRosterCell, shift: HrmsShift | undefined): string {
  if (cell.holiday) return `Holiday: ${cell.holiday}`;
  if (cell.off) return shift ? `Off (${shift.name})` : 'Off (company weekend)';
  const leave = cell.leave ? ` · on ${cell.leave.halfDay ? 'half-day ' : ''}${cell.leave.type.replace(/_/g, ' ')} leave` : '';
  if (!shift) return `Company hours${leave}`;
  return `${shift.name} ${timeRange(shift)}${cell.source === 'team' ? ' · via team' : ''}${leave}`;
}
