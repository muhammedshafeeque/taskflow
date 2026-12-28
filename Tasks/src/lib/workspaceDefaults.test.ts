import { baseCurrency, setWorkspaceDefaults } from './workspaceDefaults';

describe('workspace defaults (AUT-240)', () => {
  afterEach(() => setWorkspaceDefaults(null));

  it('starts new records in the base currency the server sent', () => {
    setWorkspaceDefaults({ baseCurrencyCode: 'inr' });
    expect(baseCurrency()).toBe('INR');
  });

  it('uses the server fallback until the defaults arrive, and after sign-out', () => {
    expect(baseCurrency()).toBe('USD');
    setWorkspaceDefaults({ baseCurrencyCode: 'EUR' });
    setWorkspaceDefaults(null);
    expect(baseCurrency()).toBe('USD');
  });

  it('ignores an empty value', () => {
    setWorkspaceDefaults({ baseCurrencyCode: '' });
    expect(baseCurrency()).toBe('USD');
  });
});
