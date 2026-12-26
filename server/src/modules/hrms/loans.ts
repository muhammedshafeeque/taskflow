/**
 * Salary advances and employee loans (AUT-187): the sums, kept apart from the database so they can be unit-tested.
 * Interest, when HR sets a rate, is simple interest on the amount for the months it is repaid over, spread evenly over
 * the instalments. Instalments are equal; the last one takes whatever rounding left over, so the total is exact.
 */

const round2 = (n: number) => Math.round(n * 100) / 100;

export type LoanKind = 'advance' | 'loan';

/** One limit from the workspace's policy: for a level (empty = everyone else), the most in months of net pay. */
export type LoanLimit = { level: string; maxMonthsOfPay: number };

export type LoanPolicy = {
  enabled: boolean;
  /** Most instalments a request may ask for. */
  maxInstalments: number;
  /** Only people past probation may ask. */
  afterProbationOnly: boolean;
  /** Yearly simple interest in percent; 0 for none. HR can change it for one loan when approving. */
  interestRate: number;
  limits: LoanLimit[];
};

export const LOAN_POLICY_DEFAULTS: LoanPolicy = { enabled: true, maxInstalments: 12, afterProbationOnly: true, interestRate: 0, limits: [{ level: '', maxMonthsOfPay: 1 }] };

/** Interest on a loan: amount × yearly rate × months ÷ 12. */
export function loanInterest(amount: number, ratePercent: number, instalments: number): number {
  if (!(ratePercent > 0) || !(amount > 0) || !(instalments > 0)) return 0;
  return round2((amount * ratePercent * instalments) / 1200);
}

/** Equal instalments of the total to repay; the last one evens out the rounding. */
export function instalmentPlan(total: number, instalments: number): number[] {
  const n = Math.max(1, Math.floor(instalments));
  const each = round2(total / n);
  const plan = Array.from({ length: n }, () => each);
  plan[n - 1] = round2(total - each * (n - 1));
  return plan;
}

/** The limit that applies to someone: the one for their level, else the one with no level, else none (0). */
export function limitFor(policy: Pick<LoanPolicy, 'limits'>, level?: string | null): number {
  const key = (level ?? '').trim().toLowerCase();
  const own = key ? policy.limits.find((l) => l.level.trim().toLowerCase() === key) : undefined;
  const any = policy.limits.find((l) => !l.level.trim());
  return (own ?? any)?.maxMonthsOfPay ?? 0;
}

/**
 * What one payroll run takes back: the instalment, or what is left when that is less. `available` is the balance not
 * already held by another draft run, so two months can never both take the same money.
 */
export function nextRecovery(instalment: number, available: number): number {
  if (!(available > 0) || !(instalment > 0)) return 0;
  return round2(Math.min(instalment, available));
}

/** How much of a recovery is interest: in proportion to the interest in the total to repay. */
export function interestPart(amount: number, interest: number, total: number): number {
  if (!(interest > 0) || !(total > 0)) return 0;
  return round2((amount * interest) / total);
}

/** "YYYY-MM" of the month after a date (UTC). Recovery starts the month after the payout unless HR says otherwise. */
export function monthAfter(d: Date): string {
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + 1;
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
}
