import type { HrmsEmployee, PayChange } from '../../lib/api';

/** Salary history (AUT-62): labels, and whether an edit changes pay (so the form asks why). */

export const PAY_SOURCE_LABEL: Record<PayChange['source'], string> = {
  create: 'Added',
  hire: 'Hired',
  offer: 'Accepted offer',
  edit: 'Edited',
  job_change: 'Job change',
};

const num = (v: unknown) => (v === undefined || v === null || v === '' ? 0 : Number(v));

/** Same rule as the server: CTC or hourly cost differ, or the currency differs while there is a CTC. */
export function payChanged(original: Partial<HrmsEmployee> | undefined, edited: Partial<HrmsEmployee>): boolean {
  if (!original) return false;
  if (num(original.annualCtc) !== num(edited.annualCtc)) return true;
  if (num(original.hourlyCostRate) !== num(edited.hourlyCostRate)) return true;
  return (original.currency ?? '') !== (edited.currency ?? '') && (num(original.annualCtc) > 0 || num(edited.annualCtc) > 0);
}

const amount = (v: number | null | undefined) => (v === null || v === undefined ? '—' : v.toLocaleString());

/** "CTC 60,000 → 66,000 INR · Hourly cost — → 35" */
export function describePayChange(p: PayChange): string {
  const parts: string[] = [];
  if (p.annualCtc) parts.push(`CTC ${p.annualCtc.from === null ? '' : `${amount(p.annualCtc.from)} → `}${amount(p.annualCtc.to)}${p.currencyAfter ? ` ${p.currencyAfter}` : ''}`);
  if (p.currency && !p.annualCtc) parts.push(`Currency ${p.currency.from ?? '—'} → ${p.currency.to ?? '—'}`);
  else if (p.currency) parts.push(`(was ${p.currency.from ?? '—'})`);
  if (p.hourlyCostRate) parts.push(`Hourly cost ${p.hourlyCostRate.from === null ? '' : `${amount(p.hourlyCostRate.from)} → `}${p.hourlyCostRate.to === null ? 'from CTC' : amount(p.hourlyCostRate.to)}`);
  return parts.join(' · ');
}
