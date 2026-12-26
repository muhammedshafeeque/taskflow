import { auditHighlight } from './auditHighlight';

describe('auditHighlight (AUT-193)', () => {
  it('marks a base currency change and exchange rate changes, and nothing else', () => {
    expect(auditHighlight({ action: 'core.company.update', meta: { changed: ['baseCurrencyCode', 'taxId'] } })).toBe('Base currency changed');
    expect(auditHighlight({ action: 'core.company.update', meta: { changed: ['taxId'] } })).toBeNull();
    expect(auditHighlight({ action: 'core.exchange_rate.set' })).toBe('Exchange rate');
    expect(auditHighlight({ action: 'core.exchange_rate.sync' })).toBe('Exchange rate');
    expect(auditHighlight({ action: 'core.modules.update' })).toBeNull();
    expect(auditHighlight({})).toBeNull();
  });
});
