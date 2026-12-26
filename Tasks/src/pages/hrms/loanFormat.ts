import type { HrmsLoan } from '../../lib/api';

/** Helpers for the advance and loan screens (AUT-187). */

export const LOAN_TONE = { pending: 'amber', approved: 'blue', active: 'violet', closed: 'green', rejected: 'red', cancelled: 'slate' } as const;
export const LOAN_STATUS_TEXT = { pending: 'Waiting for approval', approved: 'Approved, to pay out', active: 'Being recovered', closed: 'Repaid', rejected: 'Rejected', cancelled: 'Cancelled' } as const;
export const PAYOUT_TEXT = { bank_transfer: 'Bank transfer', cash: 'Cash', cheque: 'Cheque', other: 'Other' } as const;

const fmt = (n: number, currency: string) => new Intl.NumberFormat(undefined, { style: 'currency', currency: currency || 'USD', maximumFractionDigits: 2 }).format(n || 0);

/** "9,000 over 3 instalments of 3,000". */
export function termsText(l: Pick<HrmsLoan, 'totalRepayable' | 'instalments' | 'instalmentAmount' | 'interest' | 'interestRate' | 'currency'>): string {
  const interest = l.interest > 0 ? `, with ${fmt(l.interest, l.currency)} interest at ${l.interestRate}% a year` : '';
  return `${fmt(l.totalRepayable, l.currency)} over ${l.instalments} instalment${l.instalments === 1 ? '' : 's'} of ${fmt(l.instalmentAmount, l.currency)}${interest}`;
}

/** What has been taken back so far, and how many instalments that is. */
export function recoveredText(l: Pick<HrmsLoan, 'recoveries' | 'currency' | 'totalRepayable' | 'balance'>): string {
  const done = l.recoveries.filter((r) => r.status === 'recovered');
  const held = l.recoveries.filter((r) => r.status === 'held').reduce((t, r) => t + r.amount, 0);
  const paid = Math.round((l.totalRepayable - l.balance) * 100) / 100;
  return `${fmt(paid, l.currency)} repaid in ${done.length} payroll${done.length === 1 ? '' : 's'}${held ? `, ${fmt(held, l.currency)} in a draft payroll` : ''}`;
}

/** Client-side check before sending a request; null when it looks fine. */
export function requestProblem(d: { amount: string; instalments: string; reason: string }, max?: { instalments: number; available: number }): string | null {
  const amount = Number(d.amount);
  const n = Number(d.instalments);
  if (!(amount > 0)) return 'Enter an amount';
  if (!Number.isInteger(n) || n < 1) return 'Instalments must be a whole number from 1';
  if (max && n > max.instalments) return `At most ${max.instalments} instalments`;
  if (max && amount > max.available) return `You can ask for up to ${max.available}`;
  if (!d.reason.trim()) return 'Say what it is for';
  return null;
}
