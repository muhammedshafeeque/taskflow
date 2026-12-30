/**
 * Issue link types (AUT-290). A link is stored once, from its source to its target, so the target sees it the
 * other way round: if APP-1 blocks APP-2, APP-2 is blocked by APP-1. Shared by the API and the web app.
 */
export const ISSUE_LINK_TYPES = ['blocks', 'is_blocked_by', 'duplicates', 'is_duplicated_by', 'relates_to', 'clones', 'is_cloned_by'] as const;
export type IssueLinkKind = (typeof ISSUE_LINK_TYPES)[number];

export const INVERSE_LINK_TYPE: Record<IssueLinkKind, IssueLinkKind> = {
  blocks: 'is_blocked_by',
  is_blocked_by: 'blocks',
  duplicates: 'is_duplicated_by',
  is_duplicated_by: 'duplicates',
  clones: 'is_cloned_by',
  is_cloned_by: 'clones',
  relates_to: 'relates_to',
};

/** What a link means from one end: the stored type from its source, the inverse from its target. */
export function linkTypeSeenFrom<T extends string>(linkType: T, direction: 'outbound' | 'inbound'): T | IssueLinkKind {
  if (direction !== 'inbound') return linkType;
  return INVERSE_LINK_TYPE[linkType as IssueLinkKind] ?? linkType;
}

/** How each type reads before the other issue's key ("Blocked by APP-1"). */
export const ISSUE_LINK_LABELS: Record<IssueLinkKind, string> = {
  blocks: 'Blocks',
  is_blocked_by: 'Blocked by',
  duplicates: 'Duplicates',
  is_duplicated_by: 'Is duplicated by',
  relates_to: 'Relates to',
  clones: 'Clones',
  is_cloned_by: 'Cloned by',
};
