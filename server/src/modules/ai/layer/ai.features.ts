/** Every place that uses AI (AUT-111). A new AI feature adds itself here and calls `runAi` or `startAiChat`. */
export const AI_FEATURES = [
  { key: 'ask', label: 'Ask Atrium', description: 'Answers questions in plain words from the records the person may open.', sends: 'The question, and the records needed to answer it.', personal: true },
  { key: 'meeting_notes', label: 'Meeting notes to work', description: 'Proposes issues, follow-ups, decisions and risks from notes.', sends: 'The notes, and the names of projects and customers they mention.', personal: true },
  { key: 'issue_summary', label: 'Issue summary', description: 'Sums up an issue and its comments.', sends: 'The issue, its comments and the names of the people in it.', personal: false },
  { key: 'issue_draft', label: 'Draft an issue', description: 'Turns rough notes into an issue.', sends: 'The notes and the name of the project.', personal: false },
  { key: 'sprint_retro', label: 'Sprint retrospective', description: 'Drafts a retrospective from what was finished and carried over.', sends: 'The titles, status, points and assignees of the issues in the sprint.', personal: false },
  { key: 'ticket_reply', label: 'Reply to a ticket', description: 'Suggests the next reply to a customer.', sends: 'The ticket, its last 20 messages and matching help articles.', personal: false },
  { key: 'status_report', label: 'Status report summary', description: 'Writes the first version of a project status summary.', sends: 'The numbers of the project, issue titles and open risks.', personal: false },
] as const;

export type AiFeature = (typeof AI_FEATURES)[number]['key'];
export const isAiFeature = (v: unknown): v is AiFeature => AI_FEATURES.some((f) => f.key === v);
/** `personal`: belongs to the person who used it, so its text is never stored in the activity log. */
export const featureOf = (key: string) => AI_FEATURES.find((f) => f.key === key);
