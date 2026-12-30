import { renewalTermsPayload } from './contractFormTerms';

describe('renewal terms on the contract form (AUT-299)', () => {
  const filled = { noticePeriodDays: '90', renewalTermMonths: '12', upliftPercent: '5', renewalOwnerId: 'u1' };
  const empty = { noticePeriodDays: '', renewalTermMonths: '', upliftPercent: '', renewalOwnerId: '' };

  it('sends the terms as numbers on create and edit', () => {
    expect(renewalTermsPayload(filled, false)).toEqual({ noticePeriodDays: 90, renewalTermMonths: 12, upliftPercent: 5, renewalOwnerId: 'u1' });
    expect(renewalTermsPayload(filled, true)).toEqual({ noticePeriodDays: 90, renewalTermMonths: 12, upliftPercent: 5, renewalOwnerId: 'u1' });
  });

  it('leaves empty terms out on create and clears them on edit', () => {
    expect(renewalTermsPayload(empty, false)).toEqual({ noticePeriodDays: undefined, renewalTermMonths: undefined, upliftPercent: undefined, renewalOwnerId: undefined });
    expect(renewalTermsPayload(empty, true)).toEqual({ noticePeriodDays: null, renewalTermMonths: null, upliftPercent: null, renewalOwnerId: null });
  });
});
