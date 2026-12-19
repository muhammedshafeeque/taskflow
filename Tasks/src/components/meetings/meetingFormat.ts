import type { Meeting, MeetingItem, MeetingItemKind, MeetingProjectOptions } from '../../lib/api';

export const KINDS: Array<{ kind: MeetingItemKind; title: string; note: string }> = [
  { kind: 'issue', title: 'Issues', note: 'Created in the project, for the person named.' },
  { kind: 'follow_up', title: 'CRM follow-ups', note: 'Added to the deal or account.' },
  { kind: 'decision', title: 'Decisions', note: "Kept in the project's decision list." },
  { kind: 'risk', title: 'Risks', note: "Added to the project's risk register." },
  { kind: 'doc', title: 'Doc page', note: 'Summary, attendees and links to everything created here.' },
  { kind: 'recap', title: 'Recap for the customer', note: "Published in the customer portal and emailed to the customer's portal users." },
];

export type Edits = Partial<
  Pick<MeetingItem, 'title' | 'detail' | 'personId' | 'dueDate' | 'projectId' | 'issueType' | 'priority' | 'sprintId' | 'recordType' | 'recordId' | 'recordTitle' | 'probability' | 'impact' | 'spaceId'>
>;

/** Why the item can't be created as it stands now, worked out again while it is edited. Atrium checks once more when creating. */
export function blockedNow(i: MeetingItem, m: Pick<Meeting, 'canFollowUp' | 'spaces'>, project: MeetingProjectOptions | undefined): { why: string; access: boolean } | null {
  if (i.status === 'created') return null;
  const someone = (what: string) => ({ why: `Needs someone with access: you can't ${what}${project?.lead ? `. ${project.lead} leads the project` : ''}`, access: true });
  if (i.kind === 'follow_up') {
    if (!m.canFollowUp) return { why: "Needs someone with access: you can't add CRM follow-ups", access: true };
    return i.recordId ? null : { why: 'Choose the deal or account', access: false };
  }
  if (i.kind === 'doc') {
    if (!i.spaceId) return { why: 'Choose a space', access: false };
    return m.spaces.find((s) => s.id === i.spaceId)?.canEdit ? null : { why: "Needs someone with access: you can't add pages to this space", access: true };
  }
  if (!i.projectId) return { why: 'Choose a project', access: false };
  if (!project) return { why: 'Loading the project…', access: false };
  if (i.kind === 'issue') return project.can.issue ? null : someone(`create issues in ${project.key}`);
  if (i.kind === 'recap') {
    if (!project.can.recap) return someone(`send reports to the customer of ${project.key}`);
    return project.hasCustomer ? null : { why: `${project.key} has no customer in the portal`, access: false };
  }
  return project.can.risk ? null : someone(`change the risk register of ${project.key}`);
}

/** Ready to tick together: clear, allowed, and not already there. The recap goes to a customer, so it is always ticked by hand. */
export const ready = (i: MeetingItem, blocked: unknown) => i.status === 'proposed' && !blocked && i.kind !== 'recap' && i.confidence !== 'low' && i.duplicates.length === 0;

export const CONFIDENCE = { high: 'Clearly agreed', medium: 'Likely', low: 'Only an idea' } as const;

export const ACCEPTED_FILES = '.txt,.md,.vtt,.srt';
