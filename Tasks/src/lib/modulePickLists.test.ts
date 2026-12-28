import { setPickLists } from './pickLists';
import { assetCategories, hasNetworkDetails, holdsCompanyData, poCreates, requestTypes } from './modulePickLists';

describe('module pick lists (AUT-246)', () => {
  afterEach(() => setPickLists(null));

  it('follows the defaults until the workspace lists load', () => {
    expect(hasNetworkDetails('server')).toBe(true);
    expect(hasNetworkDetails('laptop')).toBe(false);
    expect(holdsCompanyData('laptop')).toBe(true);
    expect(poCreates('services')).toBe('never');
    expect(poCreates('hardware')).toBe('asset');
    expect(requestTypes().map((t) => t.id)).toEqual(['bug', 'feature', 'suggestion', 'concern', 'other']);
  });

  it('reads behaviour from the option, not its name: a "Rack" category with network details shows the network fields', () => {
    setPickLists([
      {
        key: 'assets.category',
        module: 'assets',
        label: 'Asset categories',
        canChange: true,
        options: [
          { key: 'server', label: 'Server', active: true, props: { networkDetails: false, holdsData: true } },
          { key: 'rack', label: 'Rack', active: true, custom: true, props: { networkDetails: true, holdsData: false } },
          { key: 'laptop', label: 'Laptop', active: false, props: { networkDetails: false, holdsData: true } },
        ],
      },
      { key: 'procurement.po_category', module: 'procurement', label: 'PO categories', canChange: true, options: [{ key: 'cloud', label: 'Cloud', active: true, props: { creates: 'license' } }] },
    ]);
    expect(hasNetworkDetails('rack')).toBe(true);
    expect(hasNetworkDetails('server')).toBe(false);
    expect(holdsCompanyData('rack')).toBe(false);
    expect(assetCategories().map((c) => c.id)).toEqual(['server', 'rack']);
    expect(assetCategories('laptop').map((c) => c.id)).toEqual(['server', 'rack', 'laptop']);
    expect(poCreates('cloud')).toBe('license');
  });
});
