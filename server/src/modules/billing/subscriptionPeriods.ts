/**
 * Subscription periods and proration (AUT-152). Pure date and money maths, kept apart so it can be tested without a
 * database.
 *
 * A subscription is billed on its next billing date N. In advance, the invoice made on N covers [N, N + cycle); in
 * arrears, it covers [N - cycle, N). Usage (hours, tickets) is always for the period that just ended, [N - cycle, N).
 * Periods are half open: `end` is the first day after the period; `lastDay` is the day shown on the invoice.
 */
export type Cycle = 'monthly' | 'quarterly' | 'annual';
export type Timing = 'advance' | 'arrears';

const DAY = 24 * 60 * 60 * 1000;
const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

export function startOfUtcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

const MONTHS: Record<Cycle, number> = { monthly: 1, quarterly: 3, annual: 12 };

/** `d` moved by `n` cycles, keeping the day of the month where it can (31 Jan + 1 month = 28 or 29 Feb). */
export function addCycles(d: Date, cycle: Cycle | string, n = 1): Date {
  const months = (MONTHS[cycle as Cycle] ?? 1) * n;
  const day = d.getUTCDate();
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, lastDay));
  return target;
}

export type Period = { start: Date; end: Date; lastDay: Date; days: number };

function period(start: Date, end: Date): Period {
  const s = startOfUtcDay(start);
  const e = startOfUtcDay(end);
  return { start: s, end: e, lastDay: new Date(e.getTime() - DAY), days: Math.max(0, Math.round((e.getTime() - s.getTime()) / DAY)) };
}

/** The period an invoice made on `billingDate` bills the plan for. */
export function servicePeriod(billingDate: Date, cycle: Cycle | string, timing: Timing | string = 'advance'): Period {
  return timing === 'arrears' ? period(addCycles(billingDate, cycle, -1), billingDate) : period(billingDate, addCycles(billingDate, cycle, 1));
}

/** The period whose usage an invoice made on `billingDate` bills: always the one that just ended. */
export function usagePeriod(billingDate: Date, cycle: Cycle | string): Period {
  return period(addCycles(billingDate, cycle, -1), billingDate);
}

export type Proration = {
  /** Positive: a charge; negative: a credit. */
  amount: number;
  periodStart: Date;
  periodLastDay: Date;
  days: number;
  periodDays: number;
  description: string;
};

/**
 * What changing the price from `oldAmount` to `newAmount` on `effective` is worth for the current period, or null
 * when there is nothing to settle (the change is outside the current period, or that period was never billed).
 *
 * - In advance, the current period [N - cycle, N) was billed at the old price: the days left are charged (or
 *   credited) at the difference.
 * - In arrears, the next invoice bills the whole current period at the new price: the days before the change are
 *   put right at the difference the other way.
 */
export function prorate(input: {
  oldAmount: number;
  newAmount: number;
  effective: Date;
  nextBillingDate?: Date | null;
  startDate: Date;
  cycle: Cycle | string;
  timing?: Timing | string;
  label?: string;
}): Proration | null {
  const { oldAmount, newAmount, cycle } = input;
  const timing = input.timing === 'arrears' ? 'arrears' : 'advance';
  if (!input.nextBillingDate || r2(oldAmount) === r2(newAmount)) return null;
  const N = startOfUtcDay(input.nextBillingDate);
  const current = period(addCycles(N, cycle, -1), N);
  const effective = startOfUtcDay(input.effective);
  const subStart = startOfUtcDay(input.startDate);
  if (effective < current.start || effective >= current.end || effective < subStart || current.days <= 0) return null;
  // In advance, nothing was billed yet while the next billing date is still the start date.
  if (timing === 'advance' && N.getTime() <= subStart.getTime()) return null;
  const label = input.label ?? 'Plan change';
  const daysLeft = Math.round((current.end.getTime() - effective.getTime()) / DAY);
  const daysUsed = current.days - daysLeft;
  if (timing === 'advance') {
    const amount = r2(((newAmount - oldAmount) * daysLeft) / current.days);
    if (amount === 0) return null;
    return {
      amount,
      periodStart: effective,
      periodLastDay: current.lastDay,
      days: daysLeft,
      periodDays: current.days,
      description: `${label}: ${amount > 0 ? 'charge' : 'credit'} for ${daysLeft} of ${current.days} days at the new price`,
    };
  }
  if (daysUsed <= 0) return null;
  const amount = r2(((oldAmount - newAmount) * daysUsed) / current.days);
  if (amount === 0) return null;
  return {
    amount,
    periodStart: current.start,
    periodLastDay: new Date(effective.getTime() - DAY),
    days: daysUsed,
    periodDays: current.days,
    description: `${label}: ${amount > 0 ? 'charge' : 'credit'} for ${daysUsed} of ${current.days} days before the change, at the old price`,
  };
}
