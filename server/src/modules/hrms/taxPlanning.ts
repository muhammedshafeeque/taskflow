/**
 * Tax planning (AUT-186): the pure maths. Nothing here knows a country: the financial year, the regimes with their
 * bands, standard deduction, rebate and surcharge-style cess, and the sections with their limits are the workspace's.
 */
import { progressiveTax } from './statutory';

const round2 = (n: number) => Math.round(n * 100) / 100;

export type TaxBand = { from: number; to?: number | null; rate: number };
export type TaxRegime = { code: string; name: string; bands: TaxBand[]; standardDeduction: number; allowsSections: boolean; rebateIncomeLimit?: number | null; rebateMax?: number | null; cessPercent: number };
export type TaxSection = { code: string; name: string; limit?: number | null; regimes: string[]; needsLandlord?: boolean; help?: string };
export type DeclarationItem = { section: string; declared: number; proofAmount?: number | null; verifiedAmount?: number | null; status: 'declared' | 'submitted' | 'verified' | 'rejected' };

/** "YYYY-MM" periods of a financial year that starts at `startPeriod`, twelve of them. */
export function yearPeriods(startPeriod: string): string[] {
  const [y, m] = startPeriod.split('-').map(Number);
  return Array.from({ length: 12 }, (_, i) => {
    const d = new Date(Date.UTC(y, m - 1 + i, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  });
}

/** Months still to be paid in the year, this one included; up to the month of leaving when that is in the year. */
export function monthsLeft(startPeriod: string, period: string, exitPeriod?: string | null): number {
  const periods = yearPeriods(startPeriod);
  const at = periods.indexOf(period);
  if (at < 0) return 0;
  const last = exitPeriod && periods.includes(exitPeriod) ? periods.indexOf(exitPeriod) : 11;
  return Math.max(1, last - at + 1);
}

/** What one item counts for: verified amount once checked, nothing once rejected, the declared amount until the proof deadline. */
export function itemAmount(item: DeclarationItem, proofDeadlinePassed: boolean): number {
  if (item.status === 'verified') return Math.max(0, item.verifiedAmount ?? item.proofAmount ?? item.declared ?? 0);
  if (item.status === 'rejected') return 0;
  return proofDeadlinePassed ? 0 : Math.max(0, item.declared ?? 0);
}

/** Total deductions under the regime: each section capped at its limit; sections the regime doesn't allow count nothing. */
export function sectionDeductions(items: DeclarationItem[], sections: TaxSection[], regime: TaxRegime, proofDeadlinePassed: boolean): { total: number; bySection: Array<{ code: string; name: string; amount: number }> } {
  if (!regime.allowsSections) return { total: 0, bySection: [] };
  const bySection: Array<{ code: string; name: string; amount: number }> = [];
  for (const s of sections) {
    if (s.regimes.length && !s.regimes.includes(regime.code)) continue;
    const sum = items.filter((i) => i.section === s.code).reduce((t, i) => t + itemAmount(i, proofDeadlinePassed), 0);
    const amount = round2(s.limit !== null && s.limit !== undefined ? Math.min(sum, s.limit) : sum);
    if (amount > 0) bySection.push({ code: s.code, name: s.name, amount });
  }
  return { total: round2(bySection.reduce((t, s) => t + s.amount, 0)), bySection };
}

/** Yearly tax on a taxable income under a regime: bands, then the rebate, then cess on what is left. */
export function annualTax(taxable: number, regime: TaxRegime): number {
  let tax = progressiveTax(Math.max(0, taxable), regime.bands.map((b) => ({ from: b.from, to: b.to ?? null, employeeRate: b.rate })));
  if (regime.rebateIncomeLimit !== null && regime.rebateIncomeLimit !== undefined && taxable <= regime.rebateIncomeLimit) {
    tax = Math.max(0, tax - (regime.rebateMax ?? tax));
  }
  return round2(tax * (1 + (regime.cessPercent ?? 0) / 100));
}

export type TaxProjection = {
  taxYear: string;
  regime: string;
  projectedGross: number;
  standardDeduction: number;
  deductions: number;
  taxable: number;
  annualTax: number;
  deductedSoFar: number;
  monthsLeft: number;
  thisMonth: number;
};

/**
 * This month's tax: the year's gross projected from what was paid so far, this month, and the regular salary for the
 * months left; less the standard deduction and declared or verified deductions; the year's tax less what was already
 * deducted, spread over the months left.
 */
export function projectTax(input: {
  taxYear: string;
  regime: TaxRegime;
  earlierGross: number;
  earlierTax: number;
  thisGross: number;
  regularGross: number;
  monthsLeft: number;
  deductions: number;
}): TaxProjection {
  const left = Math.max(1, input.monthsLeft);
  const projectedGross = round2(input.earlierGross + input.thisGross + input.regularGross * (left - 1));
  const standardDeduction = Math.min(projectedGross, input.regime.standardDeduction ?? 0);
  const taxable = round2(Math.max(0, projectedGross - standardDeduction - input.deductions));
  const tax = annualTax(taxable, input.regime);
  const thisMonth = Math.max(0, Math.round((tax - input.earlierTax) / left));
  return { taxYear: input.taxYear, regime: input.regime.name, projectedGross, standardDeduction, deductions: input.deductions, taxable, annualTax: tax, deductedSoFar: round2(input.earlierTax), monthsLeft: left, thisMonth };
}
