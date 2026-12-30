import { renewalTermsPayload } from './contractFormTerms';

describe('renewal terms on the contract form (AUT-299)', () => {
  const filled = { noticePeriodDays: '90', renewalTermMonths: '12', upliftPercent: '5', renewalOwnerId: 'u1' };
  const empty = { noticePeriodDays: '', renewalTermMonths: '', upliftPercent: '', renewalOwnerId: '' };

  it('sends the terms as numbers on create and edit', () => {
    expect(renewalTermsPayload(filled, false)).toEqual({ noticePeriodDays: 90, renewalTermMonths: 12, upliftPercent: 5, renewalOwnerId: 'u1' });
    expect(renewalTermsPayload(filled, true)).toMatchObject({ noticePeriodDays: 90, renewalTermMonths: 12, upliftPercent: 5, renewalOwnerId: 'u1' });
  });

  it('leaves empty terms out on create and clears them on edit', () => {
    expect(renewalTermsPayload(empty, false)).toEqual({ noticePeriodDays: undefined, renewalTermMonths: undefined, upliftPercent: undefined, renewalOwnerId: undefined });
    expect(renewalTermsPayload(empty, true)).toEqual({
      noticePeriodDays: null,
      renewalTermMonths: null,
      upliftPercent: null,
      renewalOwnerId: null,
      paymentTermsDays: null,
      liabilityCap: null,
      governingLaw: null,
    });
  });

  it('sends payment terms, liability cap and governing law (AUT-304)', () => {
    const terms = { ...empty, paymentTermsDays: '45', liabilityCap: ' 12 months of fees ', governingLaw: 'Laws of India' };
    expect(renewalTermsPayload(terms, false)).toMatchObject({ paymentTermsDays: 45, liabilityCap: '12 months of fees', governingLaw: 'Laws of India' });
    expect(renewalTermsPayload({ ...terms, liabilityCap: '  ' }, true)).toMatchObject({ paymentTermsDays: 45, liabilityCap: null });
  });
});
