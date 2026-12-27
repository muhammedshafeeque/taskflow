/**
 * Rules of the licence lifecycle (AUT-213) that need no database.
 */
import { licenseAnnualCost } from '../assetMath';

export interface Person {
  teamIds: string[];
  department?: string | null;
  designation?: string | null;
  level?: string | null;
  roleId?: string | null;
}
export interface RuleLike {
  teamIds: string[];
  departments: string[];
  designations: string[];
  levels: string[];
  roleIds: string[];
}

const same = (a?: string | null, b?: string) => Boolean(a && b && a.trim().toLowerCase() === b.trim().toLowerCase());

/** A rule with no condition matches nobody, so an empty rule never hands out seats to the whole company. */
export function ruleMatches(rule: RuleLike, p: Person): boolean {
  const conditions = [
    rule.teamIds.length ? rule.teamIds.some((t) => p.teamIds.includes(t)) : null,
    rule.departments.length ? rule.departments.some((d) => same(p.department, d)) : null,
    rule.designations.length ? rule.designations.some((d) => same(p.designation, d)) : null,
    rule.levels.length ? rule.levels.some((l) => same(p.level, l)) : null,
    rule.roleIds.length ? rule.roleIds.includes(String(p.roleId ?? '')) : null,
  ].filter((c): c is boolean => c !== null);
  return conditions.length > 0 && conditions.every(Boolean);
}

/** One seat's yearly cost from the licence price and billing period. */
export const seatYearCost = (l: { seatCost?: number; billingPeriod?: string }) => licenseAnnualCost({ seatsTotal: 1, seatCost: l.seatCost ?? 0, billingPeriod: l.billingPeriod as 'monthly' | 'yearly' });

/**
 * What the owner sees before renewal: seats bought, held and installed, how much is used, and a suggestion to reduce
 * to what is used (with its yearly saving) when under 70% is used.
 */
export function renewalSnapshot(l: { seatsTotal: number; seatCost?: number; billingPeriod?: string; currency?: string }, assigned: number, installed: number | null) {
  const inUse = Math.max(assigned, installed ?? 0);
  const total = Math.max(0, l.seatsTotal);
  const utilisationPercent = total ? Math.round((inUse / total) * 100) : 0;
  const perSeat = seatYearCost(l);
  const suggestedSeats = utilisationPercent < 70 ? Math.max(inUse, total ? 1 : 0) : total;
  return {
    seatsTotal: total,
    assigned,
    installed,
    unusedSeats: Math.max(0, total - inUse),
    utilisationPercent,
    annualCost: Math.round(perSeat * total * 100) / 100,
    currency: l.currency || 'USD',
    suggestedSeats,
    suggestedSaving: Math.round(perSeat * (total - suggestedSeats) * 100) / 100,
  };
}

/** Yearly cost change of a renewal choice (negative is a saving). */
export function choiceChange(l: { seatsTotal: number; seatCost?: number; billingPeriod?: string }, choice: 'renew' | 'reduce' | 'cancel', newSeats?: number): number {
  const perSeat = seatYearCost(l);
  const seats = choice === 'cancel' ? 0 : choice === 'reduce' ? (newSeats ?? l.seatsTotal) : l.seatsTotal;
  return Math.round(perSeat * (seats - l.seatsTotal) * 100) / 100;
}

/** The next renewal date after one term. */
export function nextRenewal(date: Date, billingPeriod: string | undefined): Date {
  const d = new Date(date);
  if (billingPeriod === 'monthly') d.setUTCMonth(d.getUTCMonth() + 1);
  else d.setUTCFullYear(d.getUTCFullYear() + 1);
  return d;
}

/**
 * Seats to reclaim: not used for `days` (by the last use reported), or, with no use ever reported, held that long and
 * not installed on any of the person's devices when installs are known.
 */
export function reclaimable(
  seat: { assignedAt: Date; lastUsedAt?: Date | null },
  days: number,
  now: Date,
  installedOnTheirDevice: boolean | null
): { reclaim: boolean; reason: string } {
  const cutoff = now.getTime() - days * 86_400_000;
  if (seat.lastUsedAt) {
    return new Date(seat.lastUsedAt).getTime() < cutoff ? { reclaim: true, reason: `Not used for over ${days} days` } : { reclaim: false, reason: '' };
  }
  if (new Date(seat.assignedAt).getTime() >= cutoff) return { reclaim: false, reason: '' };
  if (installedOnTheirDevice === false) return { reclaim: true, reason: `No use reported in ${days} days and not installed on their devices` };
  if (installedOnTheirDevice === null) return { reclaim: true, reason: `No use reported in ${days} days` };
  return { reclaim: false, reason: '' };
}
