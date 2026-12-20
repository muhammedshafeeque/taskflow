import { STOP, plain } from '../../ai/ai.service';

/** The words that count in a text, in any language. */
export function wordsOf(text: string): Set<string> {
  return new Set((plain(text, 8000).toLowerCase().match(/[\p{L}\p{M}\p{N}]{3,}/gu) ?? []).filter((w) => !STOP.has(w)));
}

/**
 * The texts most like the query, best first. Rare words count more, and words in the title count double. Two words must
 * match, so that one common word never brings up an unrelated text. This only picks what the AI gets to judge.
 */
export function rank<T>(query: string, items: T[], textOf: (item: T) => { title: string; body: string }, max: number): T[] {
  const wanted = [...wordsOf(query)];
  if (!wanted.length) return [];
  const docs = items.map((item) => {
    const { title, body } = textOf(item);
    return { item, title: wordsOf(title), all: wordsOf(`${title} ${body}`) };
  });
  const weight = new Map(wanted.map((w) => [w, Math.log(1 + docs.length / Math.max(1, docs.filter((d) => d.all.has(w)).length))]));
  return docs
    .map((d) => {
      const hits = wanted.filter((w) => d.all.has(w));
      return { item: d.item, hits: hits.length, score: hits.reduce((n, w) => n + weight.get(w)! * (d.title.has(w) ? 2 : 1), 0) };
    })
    .filter((d) => d.hits >= Math.min(2, wanted.length))
    .sort((a, b) => b.score - a.score)
    .slice(0, max)
    .map((d) => d.item);
}

export const text = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
