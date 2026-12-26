import { LETTER_FIELDS, LETTER_STATE, kindLabel } from './letterFormat';

describe('letter labels (AUT-185)', () => {
  it('names each type and state', () => {
    expect(kindLabel('salary_certificate')).toBe('Salary certificate');
    expect(LETTER_STATE.revoked).toBe('Withdrawn');
    expect(LETTER_FIELDS).toContain('annualCtc');
  });
});
