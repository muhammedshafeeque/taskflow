import { ISSUE_LINK_LABELS, linkTypeSeenFrom, type IssueLinkKind } from '@shared/constants/issueLinkTypes';
import type { IssueLink, IssueLinkTypeWithVirtual } from './api';

const LABELS: Record<IssueLinkTypeWithVirtual, string> = { ...ISSUE_LINK_LABELS, is_subtask_of: 'Parent task' };

/** A link's label from this issue's side: one stored on the other issue reads the other way round (AUT-290). */
export function linkLabel(link: Pick<IssueLink, 'linkType' | 'direction' | 'relation'>): string {
  return LABELS[link.relation ?? linkTypeSeenFrom(link.linkType, link.direction)] ?? link.linkType;
}

type End = string | { key?: string } | null | undefined;
const keyOf = (n: End) => (n && typeof n === 'object' ? (n.key ?? '') : '');

/** A graph edge read from its source to its target, e.g. "APP-1 blocks APP-2". */
export function edgeLabel(edge: { source?: End; target?: End; linkType?: string }): string {
  const t = edge.linkType ?? '';
  const words = t === 'parent_child' ? 'is the parent of' : (ISSUE_LINK_LABELS[t as IssueLinkKind] ?? t.replace(/_/g, ' ')).toLowerCase();
  return `${keyOf(edge.source)} ${words} ${keyOf(edge.target)}`.trim();
}
