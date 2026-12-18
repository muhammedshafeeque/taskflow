import type { RadarRing, Risk, RiskLevel } from '../../lib/api';

/** From the centre outwards. */
export const RINGS: Array<{ id: RadarRing; label: string }> = [
  { id: 'cash', label: 'Cash' },
  { id: 'people', label: 'People' },
  { id: 'customers', label: 'Customers' },
  { id: 'projects', label: 'Projects' },
];
export const ringLabel = (id: RadarRing) => RINGS.find((r) => r.id === id)?.label ?? id;

export const LEVELS: Array<{ id: RiskLevel; label: string; color: string; hint: string }> = [
  { id: 'red', label: 'Red', color: '#dc3c3d', hint: 'needs action' },
  { id: 'amber', label: 'Amber', color: '#fbb315', hint: 'getting worse or close' },
  { id: 'watch', label: 'Watch', color: 'var(--text-muted)', hint: 'small signs' },
];
export const levelOf = (id: RiskLevel) => LEVELS.find((l) => l.id === id)!;

export function trendText(trend: Risk['trend']): { icon: string; text: string; tone: string } | null {
  if (!trend) return null;
  if (trend.change === 0) return { icon: '→', text: 'No change in a week', tone: 'text-[color:var(--text-muted)]' };
  return trend.change > 0
    ? { icon: '▲', text: `Up ${trend.change} in a week`, tone: 'text-rose-600 dark:text-rose-400' }
    : { icon: '▼', text: `Down ${-trend.change} in a week`, tone: 'text-emerald-600 dark:text-emerald-400' };
}

/** A calendar day (YYYY-MM-DD) for reading. */
export const dayText = (ymd: string) => new Date(`${ymd}T00:00:00Z`).toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' });
