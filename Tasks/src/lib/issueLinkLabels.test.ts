import { edgeLabel, linkLabel } from './issueLinkLabels';

describe('issue link labels (AUT-290)', () => {
  it('reads a link stored on the other issue the other way round', () => {
    expect(linkLabel({ linkType: 'blocks', direction: 'inbound' })).toBe('Blocked by');
    expect(linkLabel({ linkType: 'blocks', direction: 'outbound' })).toBe('Blocks');
    expect(linkLabel({ linkType: 'duplicates', direction: 'inbound' })).toBe('Is duplicated by');
    expect(linkLabel({ linkType: 'clones', direction: 'inbound' })).toBe('Cloned by');
    expect(linkLabel({ linkType: 'relates_to', direction: 'inbound' })).toBe('Relates to');
    expect(linkLabel({ linkType: 'is_subtask_of', direction: 'outbound' })).toBe('Parent task');
  });

  it('uses the relation the server sends', () => {
    expect(linkLabel({ linkType: 'blocks', direction: 'inbound', relation: 'is_blocked_by' })).toBe('Blocked by');
  });

  it('labels a graph edge from source to target', () => {
    expect(edgeLabel({ source: { key: 'APP-1' }, target: { key: 'APP-2' }, linkType: 'blocks' })).toBe('APP-1 blocks APP-2');
    expect(edgeLabel({ source: { key: 'APP-1' }, target: { key: 'APP-3' }, linkType: 'parent_child' })).toBe('APP-1 is the parent of APP-3');
  });
});
