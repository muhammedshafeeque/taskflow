/**
 * When a recurring issue is due next (AUT-129). Rules run in the series' own time zone:
 * - daily: every `interval` days from the start date
 * - weekly: on `weekdays` (0 = Sunday … 6 = Saturday; default the start date's weekday) of every `interval` weeks
 * - monthly: on `monthDay` (last day of shorter months) of every `interval` months from the start month
 * - cron: a 5-field expression "minute hour day-of-month month day-of-week" with *, lists, ranges and steps
 * The time of day is `time` (HH:MM) except for cron, which carries its own.
 */

export type RecurrenceFrequency = 'daily' | 'weekly' | 'monthly' | 'cron';

export interface RecurrenceRule {
  frequency: RecurrenceFrequency;
  interval?: number;
  weekdays?: number[];
  monthDay?: number;
  time?: string;
  cron?: string;
  timeZone?: string;
}

const DAY = 86_400_000;

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function parts(utcMs: number, tz: string) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const p = Object.fromEntries(f.formatToParts(new Date(utcMs)).map((x) => [x.type, x.value]));
  return { y: Number(p.year), m: Number(p.month) - 1, d: Number(p.day), h: Number(p.hour) % 24, mi: Number(p.minute), s: Number(p.second) };
}

function offset(utcMs: number, tz: string): number {
  const p = parts(utcMs, tz);
  return Date.UTC(p.y, p.m, p.d, p.h, p.mi, p.s) - Math.floor(utcMs / 1000) * 1000;
}

/** The instant of a wall-clock time in a time zone. */
export function zonedToUtc(y: number, m: number, d: number, h: number, mi: number, tz: string): number {
  const guess = Date.UTC(y, m, d, h, mi);
  const first = guess - offset(guess, tz);
  const second = guess - offset(first, tz);
  return second;
}

/** The calendar date of an instant in a time zone, as a UTC midnight timestamp (for day arithmetic). */
export function localDay(utcMs: number, tz: string): number {
  const p = parts(utcMs, tz);
  return Date.UTC(p.y, p.m, p.d);
}

export function dayString(dayMs: number): string {
  return new Date(dayMs).toISOString().slice(0, 10);
}

function parseField(field: string, min: number, max: number): Set<number> | null {
  const out = new Set<number>();
  for (const part of field.split(',')) {
    const m = part.match(/^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/);
    if (!m) return null;
    const step = m[2] ? Number(m[2]) : 1;
    if (step < 1) return null;
    let lo = min;
    let hi = max;
    if (m[1] !== '*') {
      const [a, b] = m[1].split('-').map(Number);
      lo = a;
      hi = b ?? (m[2] ? max : a);
    }
    if (lo < min || hi > max || lo > hi) return null;
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

export function parseCron(expr: string) {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) return null;
  const minute = parseField(f[0], 0, 59);
  const hour = parseField(f[1], 0, 23);
  const dom = parseField(f[2], 1, 31);
  const month = parseField(f[3], 1, 12);
  const dowRaw = parseField(f[4].replace(/\b7\b/g, '0'), 0, 6);
  if (!minute || !hour || !dom || !month || !dowRaw) return null;
  return { minute, hour, dom, month, dow: dowRaw, domAny: f[2] === '*', dowAny: f[4] === '*' };
}

export function parseTime(time: string | undefined): { h: number; mi: number } | null {
  const m = (time ?? '09:00').match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  return m ? { h: Number(m[1]), mi: Number(m[2]) } : null;
}

/** A problem with the rule, in words, or null when it is fine. */
export function ruleProblem(rule: RecurrenceRule): string | null {
  if (rule.timeZone && !isValidTimeZone(rule.timeZone)) return 'Unknown time zone';
  if (rule.interval != null && (!Number.isInteger(rule.interval) || rule.interval < 1 || rule.interval > 365)) return 'Repeat every 1 to 365';
  if (rule.frequency === 'cron') return parseCron(rule.cron ?? '') ? null : 'Use a 5-part schedule: minute hour day-of-month month day-of-week';
  if (!parseTime(rule.time)) return 'Time must be HH:MM';
  if (rule.frequency === 'weekly' && rule.weekdays?.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) return 'Weekdays are 0 (Sunday) to 6 (Saturday)';
  if (rule.frequency === 'monthly' && rule.monthDay != null && (!Number.isInteger(rule.monthDay) || rule.monthDay < 1 || rule.monthDay > 31)) return 'Day of the month is 1 to 31';
  return null;
}

const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();

/** The first time the rule fires strictly after `after`, on or after the start day; null when none in two years. */
export function nextOccurrence(rule: RecurrenceRule, startDay: number, after: number): number | null {
  const tz = rule.timeZone || 'UTC';
  const interval = rule.interval ?? 1;
  const cron = rule.frequency === 'cron' ? parseCron(rule.cron ?? '') : null;
  const time = parseTime(rule.time) ?? { h: 9, mi: 0 };
  const startDate = new Date(startDay);
  const startWeek = startDay - ((startDate.getUTCDay() + 6) % 7) * DAY;
  const weekdays = rule.weekdays?.length ? rule.weekdays : [startDate.getUTCDay()];
  const monthDay = rule.monthDay ?? startDate.getUTCDate();
  for (let day = Math.max(startDay, localDay(after, tz)), n = 0; n < 800; day += DAY, n++) {
    const d = new Date(day);
    const y = d.getUTCFullYear();
    const m = d.getUTCMonth();
    const dd = d.getUTCDate();
    const dow = d.getUTCDay();
    let times: Array<{ h: number; mi: number }> = [];
    if (cron) {
      const domOk = cron.dom.has(dd);
      const dowOk = cron.dow.has(dow);
      const dayOk = cron.month.has(m + 1) && (cron.domAny && cron.dowAny ? true : cron.domAny ? dowOk : cron.dowAny ? domOk : domOk || dowOk);
      if (dayOk) for (const h of [...cron.hour].sort((a, b) => a - b)) for (const mi of [...cron.minute].sort((a, b) => a - b)) times.push({ h, mi });
    } else if (rule.frequency === 'daily') {
      if (Math.round((day - startDay) / DAY) % interval === 0) times = [time];
    } else if (rule.frequency === 'weekly') {
      const weeks = Math.floor((day - startWeek) / (7 * DAY));
      if (weeks % interval === 0 && weekdays.includes(dow)) times = [time];
    } else if (rule.frequency === 'monthly') {
      const months = (y - startDate.getUTCFullYear()) * 12 + (m - startDate.getUTCMonth());
      if (months % interval === 0 && dd === Math.min(monthDay, daysIn(y, m))) times = [time];
    }
    for (const t of times) {
      const at = zonedToUtc(y, m, dd, t.h, t.mi, tz);
      if (at > after) return at;
    }
  }
  return null;
}
