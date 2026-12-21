/** Every place that uses AI (AUT-111). A new AI feature adds itself here and calls `runAi` or `startAiChat`. */
export const AI_FEATURES = [
  { key: 'ask', label: 'Ask Atrium', description: 'Answers questions in plain words from the records the person may open.', sends: 'The question, and the records needed to answer it.', personal: true },
  { key: 'meeting_notes', label: 'Meeting notes to work', description: 'Proposes issues, follow-ups, decisions and risks from notes.', sends: 'The notes, and the names of projects and customers they mention.', personal: true },
  { key: 'issue_summary', label: 'Issue summary', description: 'Sums up an issue and its comments.', sends: 'The issue, its comments and the names of the people in it.', personal: false },
  { key: 'issue_draft', label: 'Draft an issue', description: 'Turns rough notes into an issue.', sends: 'The notes and the name of the project.', personal: false },
  { key: 'requirement_plan', label: 'Plan from a requirement', description: 'Proposes epics, stories, acceptance criteria, test cases and open questions from a signed-off requirement.', sends: 'The requirement, the version before it, and the stories already planned from it.', personal: false },
  { key: 'sprint_retro', label: 'Sprint retrospective', description: 'Drafts a retrospective from what was finished and carried over.', sends: 'The titles, status, points and assignees of the issues in the sprint.', personal: false },
  { key: 'ticket_reply', label: 'Reply to a ticket', description: 'Suggests the next reply to a customer.', sends: 'The ticket, its last 20 messages and matching help articles.', personal: false },
  { key: 'support_answer', label: 'Answer customers in the portal', description: 'Answers a customer from your help articles while they write a request.', sends: 'What the customer typed, matching published articles and their own resolved tickets.', personal: true, startsOff: true },
  { key: 'support_triage', label: 'Ticket triage', description: 'Suggests priority, queue, project, support level and duplicates for each new ticket.', sends: 'The ticket, similar tickets, and the names of queues, levels and the projects of the customer.', personal: false, startsOff: true },
  { key: 'kb_draft', label: 'Help articles from tickets', description: 'Drafts a help article from a resolved ticket, for someone to check and publish.', sends: 'The ticket, its messages and notes, and similar help articles.', personal: false },
  { key: 'sales_copilot', label: 'Sales copilot', description: 'Drafts follow-up emails and proposals, and turns call notes into deal updates and next steps.', sends: 'The deal, its stage, value and recent activities, your notes, and similar won quotations.', personal: false },
  { key: 'recruiting_copilot', label: 'Recruiting copilot', description: 'Drafts job descriptions and interview kits, compares CVs with the job with evidence, and turns interview notes into the feedback form. It never decides.', sends: 'The hiring request or job, and CVs and interview notes with names, photos, age, gender, marital status, family, nationality, religion, address and contact details taken out.', personal: true },
  { key: 'status_report', label: 'Status report summary', description: 'Writes the first version of a project status summary.', sends: 'The numbers of the project, issue titles and open risks.', personal: false },
] as const;

export type AiFeature = (typeof AI_FEATURES)[number]['key'];
export const isAiFeature = (v: unknown): v is AiFeature => AI_FEATURES.some((f) => f.key === v);
/** Works without anyone asking for it, so an admin turns it on first. */
export const startsOff = (key: AiFeature): boolean => AI_FEATURES.some((f) => f.key === key && 'startsOff' in f);
/** `personal`: belongs to the person who used it, so its text is never stored in the activity log. */
export const featureOf = (key: string) => AI_FEATURES.find((f) => f.key === key);
