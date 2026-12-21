import type { AssistantDraft, AssistantSource } from '../../lib/api';

/** Questions to start from in the HR assistant (AUT-116). */
export const ASSISTANT_STARTERS = [
  'Can I take Friday off?',
  'Why is my salary different this month?',
  "What's the work-from-home policy?",
  'When does my probation end?',
  'Which trainings are due?',
  'Who is my mentor?',
];

export type AnswerPart = { text: string } | { source: AssistantSource };

/** The answer with each [S1] turned into the source it names; unknown ids stay as text. */
export function answerParts(answer: string, sources: AssistantSource[]): AnswerPart[] {
  const parts: AnswerPart[] = [];
  let last = 0;
  for (const m of answer.matchAll(/\[(S\d+)\]/g)) {
    const source = sources.find((s) => s.id === m[1]);
    if (!source) continue;
    if (m.index! > last) parts.push({ text: answer.slice(last, m.index) });
    parts.push({ source });
    last = m.index! + m[0].length;
  }
  if (last < answer.length) parts.push({ text: answer.slice(last) });
  return parts;
}

const day = (s: string) => new Date(`${s}T00:00:00Z`).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });

export function draftTitle(d: AssistantDraft): string {
  if (d.kind === 'leave') return `${d.leaveType}: ${day(d.startDate)}${d.endDate !== d.startDate ? ` to ${day(d.endDate)}` : ''}${d.halfDay ? ', half day' : ''} (${d.days} working day${d.days === 1 ? '' : 's'})`;
  if (d.kind === 'expense') return `Expense claim${d.category ? `: ${d.category}` : ''}${d.description ? `, ${d.description}` : ''}`;
  return 'Question to HR';
}
