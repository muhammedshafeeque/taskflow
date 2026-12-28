import { closedFlagsFor } from './migrateStatusClosedFlag';

describe('closed flag migration (AUT-241)', () => {
  it('writes a flag only where there is none, by whole words', () => {
    const r = closedFlagsFor([
      { name: 'Backlog' },
      { name: 'Done' },
      { name: 'Unresolved' },
      { name: 'Not done' },
      { name: 'Shipped', isClosed: true },
      { name: 'Closed', isClosed: false },
    ]);
    expect(r.changed).toBe(true);
    expect(r.statuses.map((s) => s.isClosed)).toEqual([false, true, false, false, true, false]);
    expect(r.unsure).toEqual(['Unresolved', 'Not done']);
  });

  it('changes nothing when every status has a flag', () => {
    expect(closedFlagsFor([{ name: 'Done', isClosed: true }]).changed).toBe(false);
  });
});
