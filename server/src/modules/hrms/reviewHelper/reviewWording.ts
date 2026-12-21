/**
 * Wording check for appraisal text (AUT-119). A fixed list that always runs, with or without AI: words that judge
 * personality instead of work, words used against some groups more than others, vague praise or criticism, sweeping
 * claims with no example, and personal matters that do not belong in a review. Each flag says why and offers
 * neutral wording.
 */
export type WordingKind = 'biased' | 'personality' | 'vague' | 'unsupported' | 'personal';
export type WordingFlag = { phrase: string; start: number; end: number; kind: WordingKind; why: string; suggestion: string; source: 'list' | 'ai' };

type Rule = { words: string[]; kind: WordingKind; why: string; suggestion: string };

const RULES: Rule[] = [
  {
    kind: 'biased',
    words: ['aggressive', 'abrasive', 'bossy', 'shrill', 'pushy', 'feisty', 'hysterical', 'emotional', 'temperamental', 'moody', 'dramatic', 'sassy', 'high-maintenance', 'high maintenance', 'catty', 'brash'],
    why: 'Describes temperament, and these words are used more often about some groups than others.',
    suggestion: 'Describe what the person did and its effect on the work, e.g. "pushed back on the release date in the planning meeting, which delayed the decision".',
  },
  {
    kind: 'biased',
    words: ['culture fit', 'cultural fit', 'lacks gravitas', 'executive presence', 'not polished', 'lacks polish', 'too young', 'too old', 'young and', 'mature for', 'motherly', 'fatherly', 'for a woman', 'for a man', 'girl', 'guys'],
    why: 'Judges fit, image or a group the person belongs to rather than their work.',
    suggestion: 'Name the skill or result that was missing or present, with an example.',
  },
  {
    kind: 'personality',
    words: ['attitude', 'personality', 'lazy', 'arrogant', 'difficult person', 'difficult to work with', 'too nice', 'sweet', 'bubbly', 'shy', 'introverted', 'quiet', 'loud', 'not a team player'],
    why: 'Comments on who the person is, not on what they did.',
    suggestion: 'Describe the behaviour at work and its effect, e.g. "did not share the API change with the mobile team before release".',
  },
  {
    kind: 'vague',
    words: ['good job', 'great job', 'great work', 'well done', 'needs to improve', 'needs improvement', 'could be better', 'not strategic', 'room for improvement', 'meets expectations', 'solid performer', 'rock star', 'rockstar'],
    why: 'Too general to act on or to check.',
    suggestion: 'Say what exactly went well or needs to change, with one example from the evidence.',
  },
  {
    kind: 'unsupported',
    words: ['always', 'never', 'everyone', 'nobody', 'no one', 'constantly', 'all the time'],
    why: 'A sweeping claim. Reviews should rest on specific examples.',
    suggestion: 'Give the example or how often it happened, e.g. "missed 3 of 12 sprint commitments".',
  },
  {
    kind: 'personal',
    words: ['pregnan', 'maternity', 'paternity', 'family commitments', 'her kids', 'his kids', 'childcare', 'sick', 'illness', 'mental health', 'medical', 'religio', 'accent', 'married', 'divorce', 'age', 'disabilit', 'on leave', 'sick leave', 'took leave', 'time off'],
    why: 'Personal matters, health, family and leave are not part of a work review.',
    suggestion: 'Take it out, and judge only the work delivered.',
  },
];

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Every place in the text a rule matches, longest phrase first, without overlaps. */
export function checkWording(text: string): WordingFlag[] {
  const found: WordingFlag[] = [];
  for (const rule of RULES) {
    for (const word of rule.words) {
      // Stems (e.g. "pregnan") match the start of a word; whole words otherwise.
      const stem = ['pregnan', 'religio', 'disabilit'].includes(word);
      const rx = new RegExp(`(?<![\\p{L}\\p{N}])${escape(word)}${stem ? '\\p{L}*' : '(?![\\p{L}\\p{N}])'}`, 'giu');
      for (const m of text.matchAll(rx)) found.push({ phrase: m[0], start: m.index!, end: m.index! + m[0].length, kind: rule.kind, why: rule.why, suggestion: rule.suggestion, source: 'list' });
    }
  }
  found.sort((a, b) => a.start - b.start || b.end - b.start - (a.end - a.start));
  return found.filter((f, i) => !found.slice(0, i).some((g) => f.start < g.end && g.start < f.end));
}

/** Text that reads like a rating or score. AI never suggests one; such lines are dropped from what it writes. */
export const RATING_RX = /\b(rating|rated|rate (him|her|them)|score|scored|stars?)\b|\b\d+(\.\d+)?\s*(\/|out of)\s*\d+\b|\b(exceeds|meets|below) expectations\b/i;
