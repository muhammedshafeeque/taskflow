/**
 * The answer, and the check that it can be traced: facts are links to records the AI really read and the person
 * may open, or to the list a number came from.
 */
import { z } from 'zod';
import { visibleSummaries, type GraphAccess, type RecordRef } from '../../links/links.service';
import { RECORD_TYPES, isRecordType } from '../../links/recordTypes';
import type { Source, Toolbox } from './ask.tools';
import type { ToolSpec } from './ask.provider';

export type AnswerRow = { link: string | null; cells: string[] };
export type Answer = {
  /** Markdown whose only links are to Atrium pages. */
  text: string;
  columns: string[];
  rows: AnswerRow[];
  sources: Source[];
  followUps: string[];
  /** Records it cites, checked again each time the answer is shown. */
  records: RecordRef[];
  /** Why it may not be the whole picture. */
  limited: 'blocked' | 'scope' | null;
  /** Some figures could not be tied to a source. */
  unsourced: boolean;
};

export const ANSWER_TOOL: ToolSpec = {
  name: 'give_answer',
  description:
    'Give the final answer. Link facts as [text](type:id), where type is one of ' +
    `${RECORD_TYPES.join(', ')} and id is the 24-character id you read, or as [text](S3) for a count or total from source S3. Every line with a number needs such a link.`,
  schema: {
    type: 'object',
    properties: {
      answer: { type: 'string', description: 'A few sentences in plain words, with links. Markdown bold and short lists are fine.' },
      columns: { type: 'array', items: { type: 'string' }, description: 'Table headings. Leave out when a table adds nothing.' },
      rows: {
        type: 'array',
        description: 'Table rows, at most 50. Each is about one record.',
        items: {
          type: 'object',
          properties: {
            record: { type: 'string', description: 'What the row is about: type:id, or the source (S3) when it has no record type' },
            cells: { type: 'array', items: { type: ['string', 'number', 'null'] }, description: 'One value per column, as plain text' },
          },
          required: ['record', 'cells'],
        },
      },
      followUps: { type: 'array', items: { type: 'string' }, description: 'Up to 3 useful next questions' },
    },
    required: ['answer'],
  },
};

const input = z.object({
  answer: z.string().min(1),
  columns: z.array(z.string()).default([]),
  rows: z.array(z.object({ record: z.string(), cells: z.array(z.union([z.string(), z.number(), z.null()])) })).default([]),
  followUps: z.array(z.string()).default([]),
});

const LINK = /(!?)\[([^\]]*)\]\(([^)\s]*)[^)]*\)/g;
const RECORD = /^([a-z_]+):([a-f0-9]{24})$/i;

function recordRef(ref: string): RecordRef | null {
  const m = RECORD.exec(ref.trim());
  return m && isRecordType(m[1]) ? { type: m[1], id: m[2].toLowerCase() } : null;
}

/** Turns what the AI wrote into an answer to show, with the reasons it is not good enough yet. */
export async function checkAnswer(raw: unknown, box: Pick<Toolbox, 'seen' | 'sources'>, access: GraphAccess): Promise<{ answer: Omit<Answer, 'limited' | 'unsourced'>; problems: string[] } | { problems: string[]; answer: null }> {
  const parsed = input.safeParse(raw);
  if (!parsed.success) return { answer: null, problems: parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`) };
  const { answer, columns, rows, followUps } = parsed.data;
  const problems: string[] = [];

  const cited = [...[...answer.matchAll(LINK)].map((m) => m[3]), ...rows.map((r) => r.record)];
  const seen = box.seen();
  const read = cited.map(recordRef).filter((r): r is RecordRef => r !== null && seen.includes(r.id));
  const visible = await visibleSummaries(access, read);
  const used = new Set<string>();
  const records = new Map<string, RecordRef>();
  /** The page for a reference; undefined when it is not a valid one. */
  const resolve = (ref: string): { link: string | null } | undefined => {
    const id = ref.trim();
    if (box.sources.has(id)) {
      used.add(id);
      return { link: box.sources.get(id)!.link };
    }
    const r = recordRef(id);
    const hit = r && visible.get(`${r.type}:${r.id}`);
    if (!r || !hit) return undefined;
    records.set(`${r.type}:${r.id}`, r);
    return { link: hit.link };
  };

  const lines = answer.split('\n').map((line) => {
    let linked = false;
    const out = line.replace(LINK, (_all, image: string, label: string, ref: string) => {
      const hit = image ? undefined : resolve(ref);
      if (!hit) {
        problems.push(`"${ref}" is not a record you read or one of your sources`);
        return label;
      }
      linked = true;
      return hit.link ? `[${label}](${hit.link})` : label;
    });
    if (!linked && /\d/.test(out.replace(/^\s*\d+\.\s/, ''))) problems.push(`This line has a number without a link to where it came from: "${line.trim().slice(0, 120)}"`);
    return out;
  });

  if (rows.length && !columns.length) problems.push('The table needs columns');
  if (rows.length > 50) problems.push('The table has more than 50 rows: show the most important and give the count');
  const table = rows.slice(0, 50).map((r, i): AnswerRow => {
    const hit = resolve(r.record);
    if (!hit) problems.push(`Row ${i + 1}: "${r.record}" is not a record you read or one of your sources`);
    if (r.cells.length !== columns.length) problems.push(`Row ${i + 1} has ${r.cells.length} cells for ${columns.length} columns`);
    return { link: hit?.link ?? null, cells: columns.map((_c, n) => String(r.cells[n] ?? '').replace(LINK, '$2')) };
  });

  return {
    problems: [...new Set(problems)].slice(0, 12),
    answer: {
      text: lines.join('\n'),
      columns,
      rows: columns.length ? table : [],
      sources: [...box.sources.values()].filter((s) => used.has(s.id)),
      followUps: followUps.slice(0, 3).map((q) => q.slice(0, 200)),
      records: [...records.values()],
    },
  };
}
