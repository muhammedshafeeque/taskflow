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

/** What a margin can't be worked out without (AUT-377). */
export function marginMissingText(m: NonNullable<QuoteSimulation['marginMissing']>[number]): string {
  switch (m.code) {
    case 'no_price':
      return 'The lines have no price yet.';
    case 'not_planned':
      return `${m.count} line${m.count === 1 ? " isn't" : "s aren't"} planned yet, so ${m.count === 1 ? 'its' : 'their'} cost isn't known.`;
    case 'no_hourly_cost':
      return `No hourly cost for ${m.names?.length ? m.names.join(', ') : `${m.count} people`}. HR sets it from pay or a cost rate.`;
    case 'contractor_cost':
      return "What a contractor costs isn't set. CRM settings has it.";
    case 'too_few_costs':
      return `An estimate needs at least ${m.count} people with an hourly cost in HR.`;
    default:
      return '';
  }
}

/** Identical line warnings once, with how many lines they're on (AUT-377). */
export function groupedIssues(lines: QuoteSimulation['lines'], horizonEnd: string): Array<{ text: string; count: number }> {
  const counts = new Map<string, number>();
  for (const l of lines) {
    const t = issueText(l, horizonEnd);
    if (t) counts.set(t, (counts.get(t) ?? 0) + 1);
  }
  return [...counts.entries()].map(([text, count]) => ({ text, count })).sort((a, b) => b.count - a.count);
}
