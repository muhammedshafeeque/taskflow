import { INVERSE_LINK_TYPE, ISSUE_LINK_TYPES, linkTypeSeenFrom } from './issueLinkTypes';

describe('issue link types seen from either end (AUT-290)', () => {
  it('reads a link from its target the other way round', () => {
    expect(linkTypeSeenFrom('blocks', 'inbound')).toBe('is_blocked_by');
    expect(linkTypeSeenFrom('is_blocked_by', 'inbound')).toBe('blocks');
    expect(linkTypeSeenFrom('duplicates', 'inbound')).toBe('is_duplicated_by');
    expect(linkTypeSeenFrom('clones', 'inbound')).toBe('is_cloned_by');
    expect(linkTypeSeenFrom('relates_to', 'inbound')).toBe('relates_to');
  });

  it('keeps the stored type from the source, and anything it does not know', () => {
    expect(linkTypeSeenFrom('blocks', 'outbound')).toBe('blocks');
    expect(linkTypeSeenFrom('is_subtask_of', 'inbound')).toBe('is_subtask_of');
  });

  it('every type has an inverse that leads back to it', () => {
    for (const t of ISSUE_LINK_TYPES) expect(INVERSE_LINK_TYPE[INVERSE_LINK_TYPE[t]]).toBe(t);
  });
});
