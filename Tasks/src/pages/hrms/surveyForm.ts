/** Pure helpers for the survey pages (AUT-190), kept apart from the API so they can be tested. */
export type QKind = 'rating' | 'enps' | 'single' | 'multi' | 'text';
export type Q = { key: string; kind: QKind; text: string; options: string[]; required: boolean };

/** The questions a person still has to answer before they can send. */
export function missingAnswers(questions: Q[], answers: Record<string, unknown>): string[] {
  return questions
    .filter((q) => q.required)
    .filter((q) => {
      const v = answers[q.key];
      return v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);
    })
    .map((q) => q.text);
}

/** The scale a number question offers: 0 to 10 for eNPS, 1 to 5 for a rating. */
export const scaleOf = (kind: QKind) => (kind === 'enps' ? Array.from({ length: 11 }, (_, i) => i) : [1, 2, 3, 4, 5]);

/** How an eNPS reads: above 30 is good, 0 to 30 fair, below 0 poor. */
export function enpsTone(score: number | null | undefined): 'good' | 'fair' | 'poor' | 'none' {
  if (score === null || score === undefined) return 'none';
  if (score > 30) return 'good';
  if (score >= 0) return 'fair';
  return 'poor';
}

/** A survey question from what HR typed: choices one per line, and a key from its place. */
export function questionFrom(i: number, kind: QKind, text: string, choices: string): Q {
  const options = kind === 'single' || kind === 'multi' ? choices.split('\n').map((c) => c.trim()).filter(Boolean) : [];
  return { key: `q${i + 1}`, kind, text: text.trim(), options, required: kind !== 'text' };
}

export const KIND_LABEL: Record<QKind, string> = { rating: 'Rating 1 to 5', enps: 'eNPS 0 to 10', single: 'One choice', multi: 'Several choices', text: 'Written answer' };
