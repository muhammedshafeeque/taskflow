import { activeChoices, pickChoices, pickLabel, setPickList, setPickLists } from './pickLists';

const FALLBACK = [
  { id: 'website', label: 'Website' },
  { id: 'referral', label: 'Referral' },
];

describe('pick lists (AUT-245)', () => {
  afterEach(() => setPickLists(null));

  it('uses the caller defaults until the workspace lists load', () => {
    expect(activeChoices('crm.lead_source', FALLBACK)).toEqual([
      { id: 'website', label: 'Website', active: true },
      { id: 'referral', label: 'Referral', active: true },
    ]);
    expect(pickChoices('billing.line_category', ['QA'])).toEqual([{ id: 'QA', label: 'QA', active: true }]);
  });

  it('offers the workspace order and names, hides switched-off options unless the record has one', () => {
    setPickLists([
      {
        key: 'crm.lead_source',
        module: 'crm',
        label: 'Lead sources',
        canChange: true,
        options: [
          { key: 'referral', label: 'Word of mouth', order: 0, active: true },
          { key: 'website', label: 'Website', order: 1, active: false },
          { key: 'expo', label: 'Trade expo', order: 2, active: true, custom: true },
        ],
      },
    ]);
    expect(activeChoices('crm.lead_source', FALLBACK).map((o) => o.label)).toEqual(['Word of mouth', 'Trade expo']);
    expect(activeChoices('crm.lead_source', FALLBACK, 'website').map((o) => o.id)).toEqual(['referral', 'website', 'expo']);
    expect(activeChoices('crm.lead_source', FALLBACK, ['gone']).map((o) => o.id)).toEqual(['referral', 'expo', 'gone']);
    expect(pickLabel('crm.lead_source', FALLBACK, 'website')).toBe('Website');
    expect(pickLabel('crm.lead_source', FALLBACK, 'referral')).toBe('Word of mouth');
    expect(pickLabel('crm.lead_source', FALLBACK, 'unknown')).toBe('unknown');
  });

  it('takes a saved list at once', () => {
    setPickList('crm.lead_source', [{ key: 'website', label: 'Web form', active: true }]);
    expect(pickChoices('crm.lead_source', FALLBACK)).toEqual([{ id: 'website', label: 'Web form', active: true }]);
  });
});
