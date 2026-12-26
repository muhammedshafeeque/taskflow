import { SETTLEMENT_TONE, netText } from './settlementFormat';

describe('settlement formatting (AUT-182)', () => {
  it('says which way the net goes', () => {
    expect(netText(9500)).toBe('Net payable to them');
    expect(netText(0)).toBe('Net payable to them');
    expect(netText(-200)).toBe('Net they owe');
  });
  it('has a tone for every status', () => {
    expect(Object.keys(SETTLEMENT_TONE).sort()).toEqual(['approved', 'cancelled', 'draft', 'paid']);
  });
});
