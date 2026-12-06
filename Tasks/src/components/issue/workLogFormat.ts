export function parseDuration(input: string): number | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  const tokens = trimmed.split(/\s+/);
  let totalMinutes = 0;

  for (const token of tokens) {
    const m = token.match(/^([0-9]*\.?[0-9]+)(d|h|m|sec|s)$/i);
    if (!m) return null;
    const value = parseFloat(m[1]);
    const unit = m[2].toLowerCase();
    if (Number.isNaN(value) || value <= 0) return null;
    if (unit === 'd') {
      totalMinutes += value * 8 * 60;
    } else if (unit === 'h') {
      totalMinutes += value * 60;
    } else if (unit === 'm') {
      totalMinutes += value;
    } else if (unit === 's' || unit === 'sec') {
      totalMinutes += value / 60;
    }
  }

  return Math.round(totalMinutes);
}

export function formatMinutes(totalMinutes: number): string {
  if (!totalMinutes || totalMinutes <= 0) return '0m';
  const minutes = totalMinutes % 60;
  let hours = Math.floor(totalMinutes / 60);
  const days = Math.floor(hours / 8);
  hours = hours % 8;
  const parts: string[] = [];
  if (days) parts.push(`${days}d`);
  if (hours) parts.push(`${hours}h`);
  if (minutes) parts.push(`${minutes}m`);
  return parts.join(' ');
}
