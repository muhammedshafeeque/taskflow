import { blankRule, numOrNull, ruleSummary } from './statutoryFormat';

describe('statutory rule summaries (AUT-59)', () => {
  it('says what a rule does in one line', () => {
    expect(ruleSummary({ ...blankRule(), employeeRate: 12, employerRate: 12, wageCap: 15000 })).toBe('12% + 12% employer of Basic pay, capped at 15,000');
    expect(ruleSummary({ ...blankRule(), basis: 'gross', calc: 'slab', slabs: [{ from: 0, to: 14999 }, { from: 15000, to: null }], locations: ['Kerala'] })).toBe(
      '2 slabs (0–14,999, 15,000+) of Gross pay, in Kerala'
    );
    expect(ruleSummary({ ...blankRule(), basis: 'components', components: ['Basic', 'DA'], calc: 'fixed', employeeAmount: 200 })).toBe('200 of Basic, DA');
  });
  it('reads blank numbers as none', () => {
    expect(numOrNull('')).toBeNull();
    expect(numOrNull('21000')).toBe(21000);
  });
});
