import type { MarginBand, QuoteSimulation } from '../../lib/api';

/** Colour always comes with its words, so it is never the only sign. */
export const BAND: Record<MarginBand, { label: string; text: string; box: string; dot: string }> = {
  good: { label: 'On target', text: 'text-emerald-500', box: 'border-emerald-500/40 bg-emerald-500/10', dot: 'bg-emerald-500' },
  near: { label: 'Below target', text: 'text-amber-500', box: 'border-amber-500/40 bg-amber-500/10', dot: 'bg-amber-500' },
  low: { label: 'Below minimum', text: 'text-red-500', box: 'border-red-500/40 bg-red-500/10', dot: 'bg-red-500' },
  loss: { label: 'Losing money', text: 'text-red-500', box: 'border-red-500/50 bg-red-500/15', dot: 'bg-red-600' },
  unknown: { label: 'Margin unknown', text: 'text-[color:var(--text-muted)]', box: 'border-[color:var(--border-subtle)] bg-[color:var(--bg-page)]', dot: 'bg-[color:var(--text-muted)]' },
};

export const day = (d: string | null | undefined, year = false) =>
  d ? new Date(`${d}T00:00:00Z`).toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(year ? { year: 'numeric' } : {}), timeZone: 'UTC' }) : '—';

/** Why a line has no dates. */
export function issueText(l: QuoteSimulation['lines'][number], horizonEnd: string): string | null {
  switch (l.issue) {
    case 'no_hours':
      return 'Add work hours to plan this line.';
    case 'no_skill':
      return 'Add a skill or role to find people.';
    case 'nobody':
      return `Nobody here has “${l.skill}”. Pick someone, or add a contractor.`;
    case 'too_long':
      return `Not finished by ${day(horizonEnd, true)}. Add people.`;
    default:
      return null;
  }
}

export function moneyIn(n: number, currency: string): string {
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: 0 }).format(n);
  } catch {
    return `${Math.round(n)} ${currency}`;
  }
}
