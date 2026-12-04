import type { StatutoryRule, StatutorySlab } from '../../lib/api';

/** Helpers for the statutory rule screens (AUT-59). */

export const BASIS_LABEL: Record<StatutoryRule['basis'], string> = {
  basic: 'Basic pay',
  salary: 'Salary components (no one-off pay)',
  gross: 'Gross pay (incl. overtime, commission, bonuses)',
  components: 'Chosen components',
};

export const CALC_LABEL: Record<StatutoryRule['calc'], string> = {
  percent: 'Percentage of the wage',
  fixed: 'Fixed amount',
  slab: 'Slabs (the band the wage falls in)',
  progressive: 'Progressive yearly bands (income tax style)',
};

export const blankRule = (): StatutoryRule => ({
  code: '',
  name: '',
  active: true,
  basis: 'basic',
  components: [],
  calc: 'percent',
  employeeRate: 0,
  employerRate: 0,
  employeeAmount: 0,
  employerAmount: 0,
  slabs: [],
  wageCap: null,
  applyUpTo: null,
  locations: [],
  exemptEmployeeIds: [],
  rounding: 'nearest',
  currency: '',
  payableAccountId: null,
});

const n = (v?: number | null) => (v ?? 0).toLocaleString();
const range = (s: StatutorySlab) => (s.to === null || s.to === undefined ? `${n(s.from)}+` : `${n(s.from)}–${n(s.to)}`);

/** One line on what a rule does, e.g. "12% + 12% employer of Basic pay, capped at 15,000". */
export function ruleSummary(r: StatutoryRule): string {
  const on = r.basis === 'components' ? r.components.join(', ') || 'chosen components' : BASIS_LABEL[r.basis].split(' (')[0];
  let what: string;
  if (r.calc === 'percent') what = [r.employeeRate ? `${r.employeeRate}%` : '', r.employerRate ? `${r.employerRate}% employer` : ''].filter(Boolean).join(' + ');
  else if (r.calc === 'fixed') what = [r.employeeAmount ? n(r.employeeAmount) : '', r.employerAmount ? `${n(r.employerAmount)} employer` : ''].filter(Boolean).join(' + ');
  else if (r.calc === 'slab') what = `${r.slabs.length} slab${r.slabs.length === 1 ? '' : 's'} (${r.slabs.map(range).join(', ')})`;
  else what = `${r.slabs.length} yearly band${r.slabs.length === 1 ? '' : 's'}`;
  const limits = [r.wageCap ? `capped at ${n(r.wageCap)}` : '', r.applyUpTo ? `only up to ${n(r.applyUpTo)}` : '', r.locations.length ? `in ${r.locations.join(', ')}` : ''].filter(Boolean);
  return `${what} of ${on}${limits.length ? `, ${limits.join(', ')}` : ''}`;
}

/** A number from a form field, or null when blank. */
export const numOrNull = (v: string): number | null => (v.trim() === '' ? null : Number(v));
