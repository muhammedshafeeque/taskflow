/**
 * Clock times (AUT-58). Punches are instants; shifts and HR days are wall-clock times in the workspace's time
 * zone. These helpers convert between the two, read timestamps from device exports, and sum up a day's punches.
 */

export type PunchKind = 'in' | 'out' | 'auto';
export type DayFlag = 'late' | 'early' | 'missing_out' | 'missing_in';

const DAY_MIN = 24 * 60;

/** The time zone to use: the workspace's, if it is one the runtime knows, else the server's. */
export function zoneOr(tz?: string | null): string {
  if (tz) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      return tz;
    } catch {
      /* unknown zone: fall back */
    }
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

/** The wall-clock day (YYYY-MM-DD) and minute of that day an instant falls on in a time zone. */
export function wallClock(at: Date, tz: string): { ymd: string; minutes: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
      .formatToParts(at)
      .map((p) => [p.type, p.value])
  );
  return { ymd: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

/** The instant a wall-clock time in a time zone stands for (the earlier one, on a clock change). */
export function zonedToUtc(ymd: string, hh: number, mm: number, ss: number, tz: string): Date {
  const guess = Date.UTC(Number(ymd.slice(0, 4)), Number(ymd.slice(5, 7)) - 1, Number(ymd.slice(8, 10)), hh, mm, ss);
  // Two passes settle the offset, including around a daylight-saving change.
  let t = guess;
  for (let i = 0; i < 2; i++) {
    const w = wallClock(new Date(t), tz);
    const shown = Date.UTC(Number(w.ymd.slice(0, 4)), Number(w.ymd.slice(5, 7)) - 1, Number(w.ymd.slice(8, 10)), Math.floor(w.minutes / 60), w.minutes % 60, ss);
    t += guess - shown;
  }
  return new Date(t);
}

export type DateOrder = 'YMD' | 'DMY' | 'MDY';

/**
 * Reads a punch timestamp from a device export: ISO with an offset ("2026-12-01T09:03:00+05:30", used as is), or a
 * local time ("2026-12-01 09:03[:12]", "01/12/2026 09:03 AM") taken in the workspace's zone. Slash and dot dates follow `order`.
 */
export function parseTimestamp(raw: string, order: DateOrder, tz: string): Date | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const m = /^(\d{1,4})[-/.](\d{1,2})[-/.](\d{1,4})[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?$/i.exec(s);
  if (!m) return null;
  const [a, b, c] = [m[1], m[2], m[3]].map(Number);
  let y: number, mo: number, d: number;
  if (m[1].length === 4) [y, mo, d] = [a, b, c];
  else if (order === 'MDY') [mo, d, y] = [a, b, c];
  else [d, mo, y] = [a, b, c];
  if (y < 100) y += 2000;
  let hh = Number(m[4]);
  const mm = Number(m[5]);
  const ss = Number(m[6] ?? 0);
  const ampm = m[7]?.toLowerCase();
  if (ampm) {
    if (hh < 1 || hh > 12) return null;
    hh = (hh % 12) + (ampm === 'pm' ? 12 : 0);
  }
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || hh > 23 || mm > 59 || ss > 59) return null;
  const ymd = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const check = new Date(`${ymd}T00:00:00Z`);
  if (Number.isNaN(check.getTime()) || check.toISOString().slice(0, 10) !== ymd) return null;
  return zonedToUtc(ymd, hh, mm, ss, tz);
}

/** "in", "out" or "auto" from what device exports write: in/out, check-in/out, I/O, 0/1 (ZKTeco state). */
export function kindFrom(raw: unknown): PunchKind {
  const s = String(raw ?? '').trim().toLowerCase();
  if (['in', 'i', 'checkin', 'check-in', 'check in', 'c/in', '0', 'entry', 'clock in', 'clock-in'].includes(s)) return 'in';
  if (['out', 'o', 'checkout', 'check-out', 'check out', 'c/out', '1', 'exit', 'clock out', 'clock-out'].includes(s)) return 'out';
  return 'auto';
}

const toMin = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));

/** Planned hours for a day, in minutes from the start of that HR day (an overnight end is past 1440). */
export interface DayWindow {
  start: number;
  end: number;
}

export function windowOf(startTime?: string | null, endTime?: string | null): DayWindow | null {
  if (!startTime || !endTime) return null;
  const start = toMin(startTime);
  let end = toMin(endTime);
  if (end <= start) end += DAY_MIN;
  return { start, end };
}

export interface DayPunch {
  /** Minutes from the start of the HR day the punch counts for (can pass 1440 for an overnight shift). */
  minute: number;
  kind: PunchKind;
}

export interface DaySummary {
  firstIn: number | null;
  lastOut: number | null;
  workedMinutes: number;
  punchCount: number;
  flags: DayFlag[];
  lateMinutes: number;
  earlyMinutes: number;
}

/**
 * Sum up a day's punches: pair them in time order (an explicit in or out wins; an unlabeled one alternates),
 * add up the paired time, and flag late arrival, early leaving and missing punches against the planned window.
 * `open` = the day may still be going on (today), so a last missing "out" is not flagged yet.
 */
export function summarizeDay(punches: DayPunch[], window: DayWindow | null, graceMinutes: number, open = false): DaySummary {
  const sorted = [...punches].sort((a, b) => a.minute - b.minute);
  let inAt: number | null = null;
  let worked = 0;
  let firstIn: number | null = null;
  let lastOut: number | null = null;
  const flags = new Set<DayFlag>();
  for (const p of sorted) {
    const isIn = p.kind === 'in' || (p.kind === 'auto' && inAt === null);
    if (isIn) {
      // A second "in" without an "out" between: the earlier one is missing its out.
      if (inAt !== null) flags.add('missing_out');
      inAt = p.minute;
      if (firstIn === null) firstIn = p.minute;
    } else {
      if (inAt === null) flags.add('missing_in');
      else worked += p.minute - inAt;
      inAt = null;
      lastOut = p.minute;
    }
  }
  if (inAt !== null && !open) flags.add('missing_out');
  let lateMinutes = 0;
  let earlyMinutes = 0;
  if (window && sorted.length) {
    if (firstIn !== null && firstIn > window.start + graceMinutes) lateMinutes = firstIn - window.start;
    if (lastOut !== null && inAt === null && lastOut < window.end - graceMinutes) earlyMinutes = window.end - lastOut;
  }
  if (lateMinutes) flags.add('late');
  if (earlyMinutes) flags.add('early');
  // Punch minutes may carry seconds; totals are whole minutes.
  return {
    firstIn,
    lastOut,
    workedMinutes: Math.round(worked),
    punchCount: sorted.length,
    flags: [...flags],
    lateMinutes: Math.round(lateMinutes),
    earlyMinutes: Math.round(earlyMinutes),
  };
}

/** "09:05", or "02:10 (+1)" for a minute past midnight of the next day. */
export function minuteText(m: number | null | undefined): string {
  if (m === null || m === undefined) return '—';
  const day = Math.floor(m / DAY_MIN);
  const r = m - day * DAY_MIN;
  return `${String(Math.floor(r / 60)).padStart(2, '0')}:${String(r % 60).padStart(2, '0')}${day > 0 ? ` (+${day})` : ''}`;
}
