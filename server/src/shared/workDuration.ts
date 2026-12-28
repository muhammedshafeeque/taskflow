/**
 * AUT-244: work time typed and shown as "1d 2h 30m". A day is the company's working day ("Hours in a working day" in
 * Core → Company), not always 8 hours. Time is stored in minutes, so changing the setting only changes how it is
 * typed and shown. Shared by the server and the web app.
 */
export const DEFAULT_HOURS_PER_DAY = 8;

const cleanHours = (h: number | null | undefined) => (typeof h === 'number' && Number.isFinite(h) && h > 0 && h <= 24 ? h : DEFAULT_HOURS_PER_DAY);

/** Minutes for a duration such as "1d 2h 30m", or null when it can't be read. */
export function parseDuration(input: string, hoursPerDay: number = DEFAULT_HOURS_PER_DAY): number | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const dayMinutes = cleanHours(hoursPerDay) * 60;
  let totalMinutes = 0;
  for (const token of trimmed.split(/\s+/)) {
    const m = token.match(/^([0-9]*\.?[0-9]+)(d|h|m|sec|s)$/i);
    if (!m) return null;
    const value = parseFloat(m[1]);
    const unit = m[2].toLowerCase();
    if (Number.isNaN(value) || value <= 0) return null;
    if (unit === 'd') totalMinutes += value * dayMinutes;
    else if (unit === 'h') totalMinutes += value * 60;
    else if (unit === 'm') totalMinutes += value;
    else totalMinutes += value / 60;
  }
  return Math.round(totalMinutes);
}

/** "1d 2h 30m" for a number of minutes, with days of the company's length. */
export function formatMinutes(totalMinutes: number, hoursPerDay: number = DEFAULT_HOURS_PER_DAY): string {
  if (!totalMinutes || totalMinutes <= 0) return '0m';
  const dayMinutes = Math.round(cleanHours(hoursPerDay) * 60);
  const total = Math.round(totalMinutes);
  const days = Math.floor(total / dayMinutes);
  const rest = total - days * dayMinutes;
  const hours = Math.floor(rest / 60);
  const minutes = rest % 60;
  const parts: string[] = [];
  if (days) parts.push(`${days}d`);
  if (hours) parts.push(`${hours}h`);
  if (minutes) parts.push(`${minutes}m`);
  return parts.join(' ');
}

/** What "1d" means, for the hint next to a time field: "1d = 7h 30m". */
export function dayMeaning(hoursPerDay: number = DEFAULT_HOURS_PER_DAY): string {
  const minutes = Math.round(cleanHours(hoursPerDay) * 60);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `1d = ${h}h${m ? ` ${m}m` : ''}`;
}
