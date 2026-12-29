/**
 * Public holiday rules (AUT-262): works out the dates of a holiday in a given year from the rule text that the
 * date-holidays data set uses ("01-26", "easter -2", "3rd monday in January", "12-25 and if sunday then next monday").
 *
 * Only the rules that follow the Gregorian calendar are read. Holidays that follow the moon or another calendar
 * (Eid, Diwali, Chinese New Year…) are left out of the shipped file, because their dates are announced each year;
 * HR adds those themselves or from a CSV file. Nothing here touches the database or the network, and the file has no
 * imports so reference-data/holidays.mjs can run it with `node --experimental-strip-types`.
 */

export type HolidayType = 'public' | 'bank' | 'optional' | 'observance';

/** One holiday rule as shipped in lists/holidays.json. */
export interface HolidayRuleEntry {
  rule: string;
  name: string;
  type?: HolidayType;
  /** The data set marks the row itself as a day off in place of another. */
  substitute?: boolean;
  /** Years or dates the rule applies (from inclusive, to exclusive), as the data set gives them. */
  active?: Array<{ from?: string | number; to?: string | number }>;
  /** Dates the rule would give that were not holidays that year. */
  disable?: string[];
  /** Dates given instead, for that year. */
  enable?: string[];
}

export interface HolidayDate {
  /** YYYY-MM-DD */
  date: string;
  /** A day off given because the holiday fell on a weekend. */
  substitute: boolean;
}

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

/** Words that mean the rule follows the moon or another calendar. */
const OTHER_CALENDAR =
  /\b(chinese|korean|vietnamese|julian|solarterm|equinox|solstice|bengali-revised|hebrew|muharram|safar|rabi|jumada|rajab|shaban|ramadan|shawwal|dhu|nisan|iyyar|sivan|tamuz|av|elul|tishrei|cheshvan|kislev|tevet|shvat|adar|adarii|farvardin|ordibehesht|khordad|tir|mordad|shahrivar|mehr|aban|azar|dey|bahman|esfand)\b/i;

type Base = { kind: 'monthDay'; month: number; day: number } | { kind: 'date'; date: string } | { kind: 'easter'; orthodox: boolean; offset: number };
interface Step {
  count: number;
  weekday: number;
  direction: 'before' | 'after';
}
interface IfThen {
  ifDays: number[];
  direction: 'next' | 'previous';
  then: number;
}
export interface ParsedRule {
  base: Base;
  /** Weekday steps, applied from the base outwards. */
  steps: Step[];
  mode: 'move' | 'and' | 'substitutes';
  ifThens: IfThen[];
  notOn?: number[];
  onlyOn?: number[];
  days: number;
  since?: string;
  priorTo?: string;
  parity?: 'even' | 'odd';
  every?: { years: number; since: number };
}

const weekdayOf = (w: string) => WEEKDAYS.indexOf(w.toLowerCase());
const dayList = (s: string) => {
  const days = s.split(/[,\s]+/).filter(Boolean).map(weekdayOf);
  return days.length && days.every((d) => d >= 0) ? days : null;
};

/** Reads a rule, or returns null for rules this file can't work out (other calendars, conditions on other holidays). */
export function parseHolidayRule(rule: string): ParsedRule | null {
  let s = ` ${rule.replace(/#\d+/g, ' ').replace(/\s+/g, ' ').trim()} `;
  if (OTHER_CALENDAR.test(s) || /\bis (public|observance) holiday\b/i.test(s) || /\b[A-Z][a-z]+\/[A-Za-z_]+\b/.test(s)) return null;
  s = s.toLowerCase();
  const out: ParsedRule = { base: { kind: 'monthDay', month: 1, day: 1 }, steps: [], mode: 'move', ifThens: [], days: 1 };
  const take = (re: RegExp, fn: (m: RegExpMatchArray) => void) => {
    const m = s.match(re);
    if (m) {
      fn(m);
      s = s.replace(re, ' ');
    }
  };
  take(/^ substitutes /, () => (out.mode = 'substitutes'));
  take(/ every (\d+) years since (\d{4}) /, (m) => (out.every = { years: Number(m[1]), since: Number(m[2]) }));
  take(/ since (\d{4}(?:-\d\d-\d\d)?) /, (m) => (out.since = m[1]));
  take(/ prior to (\d{4}(?:-\d\d-\d\d)?) /, (m) => (out.priorTo = m[1]));
  take(/ and (?!if )/, () => undefined); // "since 2024 and prior to 2025" leaves a lone "and"
  take(/ in (even|odd) years /, (m) => (out.parity = m[1] as 'even' | 'odd'));
  take(/ \d\d:\d\d /, () => undefined);
  take(/ p(\d+)d /, (m) => (out.days = Number(m[1])));
  take(/ pt(\d+)h /, (m) => (out.days = Math.max(1, Math.ceil(Number(m[1]) / 24))));
  s = s.replace(/\s+/g, ' ');

  // Conditions: "[and] if saturday,sunday then next monday [if …]".
  const cond = s.search(/ (and )?if /);
  if (cond >= 0) {
    let tail = s.slice(cond).trim();
    s = ` ${s.slice(0, cond).trim()} `;
    if (tail.startsWith('and ')) {
      if (out.mode !== 'move') return null;
      out.mode = 'and';
      tail = tail.slice(4);
    }
    const re = /^if ([a-z, ]+?) then (next|previous) ([a-z]+)\s*/;
    while (tail) {
      const m = tail.match(re);
      if (!m) return null;
      const ifDays = dayList(m[1]);
      const then = weekdayOf(m[3]);
      if (!ifDays || then < 0) return null;
      out.ifThens.push({ ifDays, direction: m[2] as 'next' | 'previous', then });
      tail = tail.slice(m[0].length);
    }
  }
  take(/ not on ([a-z, ]+?) $/, (m) => (out.notOn = dayList(m[1]) ?? undefined));
  take(/ on ([a-z, ]+?) $/, (m) => (out.onlyOn = dayList(m[1]) ?? undefined));
  s = s.trim();

  // The date: a base at the end, with weekday steps in front of it.
  let m: RegExpMatchArray | null;
  if ((m = s.match(/(?:^| )(easter|orthodox)(?: ([-+]?\d+))?$/))) out.base = { kind: 'easter', orthodox: m[1] === 'orthodox', offset: Number(m[2] ?? 0) };
  else if ((m = s.match(/(?:^| )(\d{4})-(\d\d)-(\d\d)$/))) out.base = { kind: 'date', date: `${m[1]}-${m[2]}-${m[3]}` };
  else if ((m = s.match(/(?:^| )(\d\d)-(\d\d)$/))) out.base = { kind: 'monthDay', month: Number(m[1]), day: Number(m[2]) };
  else if ((m = s.match(/(?:^| )([a-z]+)$/)) && MONTHS.includes(m[1])) out.base = { kind: 'monthDay', month: MONTHS.indexOf(m[1]) + 1, day: 1 };
  else return null;
  let head = s.slice(0, s.length - m![0].length).trim();
  if (out.base.kind === 'monthDay' && (out.base.month < 1 || out.base.month > 12 || out.base.day < 1 || out.base.day > 31)) return null;

  // "last monday in May" and "3rd monday in January": weekday steps from the first of the month.
  const inMonth = head.match(/^(?:(.+) )?(\d(?:st|nd|rd|th)|last) ([a-z]+) in$/);
  if (inMonth) {
    if (out.base.kind !== 'monthDay' || out.base.day !== 1) return null;
    const weekday = weekdayOf(inMonth[3]);
    if (weekday < 0) return null;
    if (inMonth[2] === 'last') {
      const next = out.base.month === 12 ? { month: 1, yearShift: 1 } : { month: out.base.month + 1, yearShift: 0 };
      if (next.yearShift) return null; // "last … in December" isn't used by the data set
      out.base = { kind: 'monthDay', month: next.month, day: 1 };
      out.steps.push({ count: 1, weekday, direction: 'before' });
    } else out.steps.push({ count: parseInt(inMonth[2], 10), weekday, direction: 'after' });
    head = (inMonth[1] ?? '').trim();
  }
  // "friday after …", "2nd friday after …", "monday before …": read right to left.
  const stepRe = /(?:^| )(?:(\d(?:st|nd|rd|th)) )?([a-z]+) (before|after)$/;
  while (head) {
    const st = head.match(stepRe);
    if (!st) return null;
    const weekday = weekdayOf(st[2]);
    if (weekday < 0) return null;
    out.steps.push({ count: st[1] ? parseInt(st[1], 10) : 1, weekday, direction: st[3] as 'before' | 'after' });
    head = head.slice(0, head.length - st[0].length).trim();
  }
  return out;
}

// ── Dates ─────────────────────────────────────────────────────────────────

const DAY = 86_400_000;
const utc = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d);
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const weekdayAt = (t: number) => new Date(t).getUTCDay();

/** Western Easter Sunday (Gregorian). */
export function easterSunday(year: number): number {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return utc(year, month, day);
}

/** Orthodox Easter Sunday (Julian date shown in the Gregorian calendar; right for 1900–2099). */
export function orthodoxEasterSunday(year: number): number {
  const a = year % 4;
  const b = year % 7;
  const c = year % 19;
  const d = (19 * c + 15) % 30;
  const e = (2 * a + 4 * b - d + 34) % 7;
  const month = Math.floor((d + e + 114) / 31);
  const day = ((d + e + 114) % 31) + 1;
  return utc(year, month, day) + 13 * DAY;
}

function step(t: number, s: Step): number {
  const wd = weekdayAt(t);
  let count = s.count - 1;
  if (s.direction === 'before') {
    if (wd === s.weekday) count++;
    return t - (((7 + wd - s.weekday) % 7) + count * 7) * DAY;
  }
  return t + (((7 - wd + s.weekday) % 7) + count * 7) * DAY;
}

const yearOf = (v: string | number) => Number(String(v).slice(0, 4));
const inRange = (date: string, v: string | number | undefined, side: 'from' | 'to') => {
  if (v === undefined || v === null || v === '') return true;
  const s = String(v);
  const bound = s.length === 4 ? `${s}-01-01` : s;
  return side === 'from' ? date >= bound : date < bound;
};

/** The dates a rule gives in one year (several for multi-day holidays and substitute days). */
export function datesOfRule(parsed: ParsedRule, year: number): HolidayDate[] {
  if (parsed.parity && (year % 2 === 0) !== (parsed.parity === 'even')) return [];
  if (parsed.every && (year < parsed.every.since || (year - parsed.every.since) % parsed.every.years !== 0)) return [];
  let t: number;
  const b = parsed.base;
  if (b.kind === 'easter') t = (b.orthodox ? orthodoxEasterSunday(year) : easterSunday(year)) + b.offset * DAY;
  else if (b.kind === 'date') {
    if (yearOf(b.date) !== year) return [];
    t = Date.parse(`${b.date}T00:00:00Z`);
  } else {
    t = utc(year, b.month, b.day);
    if (new Date(t).getUTCMonth() !== b.month - 1) return []; // 02-29 in a common year
  }
  for (const s of parsed.steps) t = step(t, s);
  const start = iso(t);
  if (parsed.since && !inRange(start, parsed.since, 'from')) return [];
  if (parsed.priorTo && !inRange(start, parsed.priorTo, 'to')) return [];
  const wd = weekdayAt(t);
  if (parsed.notOn?.includes(wd) || (parsed.onlyOn && !parsed.onlyOn.includes(wd))) return [];

  const dates: Array<{ t: number; substitute: boolean }> = [];
  let moved = false;
  let cur = t;
  for (const c of parsed.ifThens) {
    if (moved) break;
    const w = weekdayAt(cur);
    if (!c.ifDays.includes(w)) continue;
    let offset: number;
    if (c.direction === 'previous') offset = -((7 + w - c.then) % 7) || -7;
    else offset = (7 - w + c.then) % 7 || 7;
    if (parsed.mode === 'and') dates.push({ t: cur, substitute: false });
    cur += offset * DAY;
    moved = true;
  }
  if (parsed.mode === 'substitutes' && !moved) return [];
  dates.push({ t: cur, substitute: moved && parsed.mode !== 'move' });
  const out: HolidayDate[] = [];
  for (const d of dates) for (let i = 0; i < parsed.days; i++) out.push({ date: iso(d.t + i * DAY), substitute: d.substitute });
  return out;
}

/** Dates of one shipped entry in a year, after its active years and the dates the data set moved by hand. */
export function datesOfEntry(entry: HolidayRuleEntry, year: number): HolidayDate[] {
  const parsed = parseHolidayRule(entry.rule);
  if (!parsed) return [];
  let dates = datesOfRule(parsed, year);
  if (entry.active?.length) dates = dates.filter((d) => entry.active!.some((r) => inRange(d.date, r.from, 'from') && inRange(d.date, r.to, 'to')));
  if (entry.disable?.length) dates = dates.filter((d) => !entry.disable!.includes(d.date));
  for (const e of entry.enable ?? []) if (yearOf(e) === year && !dates.some((d) => d.date === e)) dates.push({ date: e, substitute: false });
  return dates.map((d) => ({ ...d, substitute: d.substitute || !!entry.substitute }));
}
