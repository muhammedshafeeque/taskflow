import type { PayChange } from '../../lib/api';
import { describePayChange, payChanged } from './payHistoryFormat';

const line = (p: Partial<PayChange>) => ({ _id: '1', effectiveDate: '2026-12-01', source: 'edit', createdAt: '', ...p }) as PayChange;

describe('salary history (AUT-62)', () => {
  it('knows when an edit changes pay, as the server does', () => {
    const e = { annualCtc: 60000, hourlyCostRate: undefined, currency: 'INR' };
    expect(payChanged(e, { ...e, designation: 'Lead' })).toBe(false);
    expect(payChanged(e, { ...e, annualCtc: 61000 })).toBe(true);
    expect(payChanged(e, { ...e, hourlyCostRate: 30 })).toBe(true);
    expect(payChanged(e, { ...e, currency: 'USD' })).toBe(true);
    expect(payChanged({ annualCtc: 0, currency: 'INR' }, { annualCtc: 0, currency: 'USD' })).toBe(false);
    expect(payChanged(undefined, e)).toBe(false);
  });

  it('describes a change in one line', () => {
    expect(describePayChange(line({ annualCtc: { from: 60000, to: 66000 }, currencyAfter: 'INR' }))).toBe('CTC 60,000 → 66,000 INR');
    expect(describePayChange(line({ annualCtc: { from: null, to: 60000 }, hourlyCostRate: { from: null, to: 30 }, currencyAfter: 'INR' }))).toBe('CTC 60,000 INR · Hourly cost 30');
    expect(describePayChange(line({ hourlyCostRate: { from: 30, to: null } }))).toBe('Hourly cost 30 → from CTC');
  });
});
