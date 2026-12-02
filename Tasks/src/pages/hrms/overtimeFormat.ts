import type { HrmsOvertime } from '../../lib/api';

/** Helpers for the overtime screens (AUT-57). */

export const OVERTIME_TONE = { pending: 'amber', approved: 'green', rejected: 'red', cancelled: 'slate', paid: 'blue' } as const;

export function hoursText(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h && m ? `${h}h ${m}m` : h ? `${h}h` : `${m}m`;
}

export const overtimeDay = (v?: string | null) => (v ? new Date(v).toLocaleDateString(undefined, { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }) : '—');

/** How it will be (or was) compensated, in words. */
export function compensationText(o: HrmsOvertime): string {
  if (o.compensation === 'comp_off') return `${o.compOffDays ?? ''} comp-off day${o.compOffDays === 1 ? '' : 's'}`.trim();
  if (o.status === 'paid' && o.amount != null) return `Paid ${new Intl.NumberFormat(undefined, { style: 'currency', currency: o.currency || 'USD' }).format(o.amount)}`;
  const run = o.payrollRunId && typeof o.payrollRunId === 'object' ? ` · in ${o.payrollRunId.period} payroll` : '';
  return `Pay${o.rate ? ` at ${o.rate}×` : ''}${run}`;
}

/** Minutes from an "h:mm" or decimal-hours entry; NaN when it can't be read. */
export function minutesFrom(input: string): number {
  const t = input.trim();
  const hm = /^(\d{1,2}):([0-5]\d)$/.exec(t);
  if (hm) return Number(hm[1]) * 60 + Number(hm[2]);
  const n = Number(t);
  return t && Number.isFinite(n) ? Math.round(n * 60) : NaN;
}
