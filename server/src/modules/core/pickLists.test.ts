jest.mock('../auditLogs/logAudit', () => ({ logAudit: jest.fn() }));
import { optionsFrom, type PickListDef } from './pickLists';

const def: PickListDef = {
  key: 'test.sources',
  module: 'crm',
  label: 'Sources',
  defaults: [
    { key: 'website', label: 'Website', system: true },
    { key: 'linkedin', label: 'LinkedIn' },
    { key: 'other', label: 'Other' },
  ],
  manage: [],
};

describe('pick list options (AUT-245)', () => {
  it('are the defaults when the workspace changed nothing', () => {
    expect(optionsFrom(def, null).map((o) => [o.key, o.label, o.active])).toEqual([
      ['website', 'Website', true],
      ['linkedin', 'LinkedIn', true],
      ['other', 'Other', true],
    ]);
  });

  it('apply renames, order and switched-off options, keeping keys, and add the workspace’s own', () => {
    const o = optionsFrom(def, { changes: { linkedin: { label: 'LinkedIn ads', order: 3 }, other: { active: false } }, added: [{ key: 'instagram', label: 'Instagram', order: 1, active: true }] });
    expect(o.map((x) => x.key)).toEqual(['website', 'instagram', 'other', 'linkedin']);
    expect(o.find((x) => x.key === 'linkedin')?.label).toBe('LinkedIn ads');
    expect(o.find((x) => x.key === 'other')?.active).toBe(false);
    expect(o.find((x) => x.key === 'instagram')?.custom).toBe(true);
  });

  it('never switches a system option off', () => {
    expect(optionsFrom(def, { changes: { website: { active: false } } })[0].active).toBe(true);
  });
});
