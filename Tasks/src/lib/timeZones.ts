/**
 * Time zones for pickers (AUT-253): every zone the browser knows, plus UTC and the saved value, with the offset it has
 * today. The short list is only for browsers that can't list their zones.
 */
const FALLBACK = [
  'UTC', 'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles', 'America/Toronto', 'America/Sao_Paulo',
  'Europe/London', 'Europe/Paris', 'Europe/Berlin', 'Africa/Johannesburg', 'Asia/Riyadh', 'Asia/Dubai', 'Asia/Karachi', 'Asia/Kolkata',
  'Asia/Singapore', 'Asia/Shanghai', 'Asia/Tokyo', 'Australia/Sydney', 'Pacific/Auckland',
];

export function allTimeZones(saved?: string | null): string[] {
  let list: string[] = [];
  try {
    list = (Intl as unknown as { supportedValuesOf?: (k: 'timeZone') => string[] }).supportedValuesOf?.('timeZone') ?? [];
  } catch {
    list = [];
  }
  if (!list.length) list = FALLBACK;
  // The saved value is always shown, even when this browser doesn't list it.
  return [...new Set(['UTC', ...list, ...(saved ? [saved] : [])])];
}

/** "UTC+5", "UTC-3:30" or "UTC" for a zone today; '' when the browser doesn't know it. */
export function utcOffsetLabel(tz: string, at: Date = new Date()): string {
  try {
    const part = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'shortOffset' }).formatToParts(at).find((p) => p.type === 'timeZoneName')?.value ?? '';
    const m = /GMT([+-]\d{1,2})(?::(\d{2}))?/.exec(part);
    if (!m) return part === 'GMT' ? 'UTC' : '';
    const hours = Number(m[1]);
    const mins = m[2] && m[2] !== '00' ? `:${m[2]}` : '';
    if (!hours && !mins) return 'UTC';
    return `UTC${m[1][0]}${Math.abs(hours)}${mins}`;
  } catch {
    return '';
  }
}

export const timeZoneLabel = (tz: string, at?: Date) => {
  const off = utcOffsetLabel(tz, at);
  return off ? `${tz} (${off})` : tz;
};

/** The browser's own zone, offered when none is set. */
export function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  } catch {
    return '';
  }
}

/** Zones whose name or offset contains the search, ignoring case, spaces and underscores. */
export function filterTimeZones(list: string[], query: string): string[] {
  const q = query.trim().toLowerCase().replace(/[\s_]+/g, ' ');
  if (!q) return list;
  return list.filter((tz) => timeZoneLabel(tz).toLowerCase().replace(/_/g, ' ').includes(q));
}
