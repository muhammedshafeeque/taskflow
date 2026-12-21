/**
 * What the recruiting copilot never shows the AI (AUT-115): who the candidate is, rather than what they can do.
 * Names, photos, age and date of birth, gender, marital status, family, nationality, religion, address and contact
 * details are taken out of a CV, interview notes or anything else about a candidate before it is sent. Gendered
 * words become neutral ones. Only job-related content is left.
 *
 * It errs on the side of removing: a line that starts with a personal label goes whole, and so does the CV's header
 * (the lines before the first section heading), where names, photos and addresses sit.
 */

export const REMOVED_KINDS = {
  name: 'Name',
  photo: 'Photo',
  age: 'Age and date of birth',
  gender: 'Gender',
  marital: 'Marital status and family',
  origin: 'Nationality and religion',
  address: 'Address',
  contact: 'Email, phone and links',
} as const;
export type RemovedKind = keyof typeof REMOVED_KINDS;
export type RemovedCounts = Partial<Record<RemovedKind, number>>;

/** Labels that start a personal line, e.g. "Date of birth: 1 May 1990". The label must be followed by : - – or |. */
const label = (src: string) => new RegExp(`^(?:${src})\\s*[:|\u2013-]`, 'i');
const LABELS: Array<{ kind: RemovedKind; re: RegExp }> = [
  { kind: 'name', re: label("(?:full\\s+)?name|(?:first|last|middle|family|sur)\\s*name|father'?s?\\s+name|mother'?s?\\s+name") },
  { kind: 'photo', re: label('photo(?:graph)?|picture|image|headshot|avatar') },
  { kind: 'age', re: label('age|d\\.?o\\.?b\\.?|date\\s+of\\s+birth|birth\\s*(?:date|day|place)?|born|place\\s+of\\s+birth') },
  { kind: 'gender', re: label('gender|sex|pronouns?') },
  { kind: 'marital', re: label('(?:marital|civil)\\s+status|spouse|husband|wife|children|kids|dependents?|family') },
  { kind: 'origin', re: label('nationality|citizenship|religion|caste|ethnicity|race|passport|visa') },
  { kind: 'address', re: label('address|permanent\\s+address|current\\s+address|residence|home|location|city|pin\\s*code|zip\\s*code|postcode') },
  { kind: 'contact', re: label('e-?mail|mail|phone|mobile|cell|tel(?:ephone)?|contact|whats\\s*app|linked\\s*in|github|portfolio|website|skype') },
];

/** A section heading in a CV: the header ends at the first one. */
const SECTION = /^(#+\s*)?(summary|profile|professional\s+summary|objective|about\s+me|experience|work\s+experience|employment|work\s+history|education|skills|technical\s+skills|projects|certifications?|achievements)\b\s*:?\s*$/i;

const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const URL = /\b(?:https?:\/\/|www\.)\S+/gi;
const PHONE = /(?<![\w.-])\+?\(?\d[\d ().-]{7,16}\d(?![\w-])/g;
const IMAGE = /!\[[^\]]*\]\([^)]*\)|<img\b[^>]*>|\S+\.(?:jpe?g|png|gif|webp|heic)\b/gi;
const AGE = /\b(\d{2})\s*(?:years?|yrs?)(?:\s*old|\s+of\s+age)\b|\baged\s+\d{2}\b/gi;
const BIRTH_YEAR = /\b(?:born|b\.)\s+(?:in\s+|on\s+)?(?:\d{1,2}[\s/.-]+)?(?:[a-z]+[\s/.-]+)?(?:19|20)\d{2}\b/gi;
const GENDER_WORDS = /\b(male|female|transgender|non-?binary)\b/gi;
/** Titles only when written as titles, so "MS in Computer Science" stays. */
const TITLES = /\b(?:Mr|Mrs|Ms|Miss|Mx)\.?\s+(?=[A-Z])/g;
const MARITAL_WORDS = /\b(married|unmarried|divorced|widow(?:ed|er)?|mother of|father of)\b/gi;
const PRONOUNS: Record<string, string> = { he: 'they', she: 'they', him: 'them', her: 'their', his: 'their', hers: 'theirs', himself: 'themself', herself: 'themself' };
const PRONOUN = /\b(he|she|him|her|his|hers|himself|herself)\b/gi;

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export interface Anonymised {
  text: string;
  removed: RemovedCounts;
}

export interface Known {
  /** The candidate's name as recorded: each part of it is removed wherever it appears. */
  name?: string | null;
  email?: string | null;
  phone?: string | null;
}

/** `header`: treat the lines before the first section heading as a CV header (true for CVs, false for notes). */
export function anonymise(input: string, known: Known = {}, opts: { header?: boolean } = {}): Anonymised {
  const removed: RemovedCounts = {};
  const count = (k: RemovedKind, n = 1) => {
    if (n > 0) removed[k] = (removed[k] ?? 0) + n;
  };
  const replace = (text: string, re: RegExp, kind: RemovedKind, by: string | ((m: string) => string)) =>
    text.replace(re, (m) => {
      const out = typeof by === 'string' ? by : by(m);
      if (out !== m) count(kind);
      return out;
    });

  let lines = String(input ?? '').replace(/\r\n?/g, '\n').split('\n');

  // The header: everything before the first section heading, when the CV has one within its first lines.
  if (opts.header) {
    const first = lines.findIndex((l) => SECTION.test(l.trim()));
    if (first > 0 && first <= 12) {
      const dropped = lines.slice(0, first).filter((l) => l.trim());
      if (dropped.length) count('name');
      lines = lines.slice(first);
    }
  }

  // Lines that start with a personal label go whole.
  lines = lines.filter((line) => {
    const t = line.trim().replace(/^[-*•·\s]+/, '');
    const hit = LABELS.find((l) => l.re.test(t));
    if (hit) count(hit.kind);
    return !hit;
  });

  let text = lines.join('\n');

  // Titles first, while the name after them is still there to tell a title from a degree.
  text = replace(text, TITLES, 'gender', '');

  // The candidate's own name, in full and in parts (longest first so "Anna Maria" goes before "Anna").
  const parts = [known.name ?? '', ...(known.name ?? '').split(/\s+/)].map((p) => p.trim()).filter((p) => p.length >= 2).sort((a, b) => b.length - a.length);
  for (const p of [...new Set(parts)]) text = replace(text, new RegExp(`\\b${esc(p)}\\b`, 'gi'), 'name', '[candidate]');
  for (const v of [known.email, known.phone]) if (v && v.trim().length >= 5) text = replace(text, new RegExp(esc(v.trim()), 'gi'), 'contact', '[contact]');

  text = replace(text, EMAIL, 'contact', '[contact]');
  text = replace(text, URL, 'contact', '[link]');
  text = replace(text, IMAGE, 'photo', '');
  // Not a year range such as "2018 - 2021", nor a date such as 01.05.2019.
  text = replace(text, PHONE, 'contact', (m) => (/^((19|20)\d{2}\s*-\s*(19|20)\d{2}|\d{1,2}[./-]\d{1,2}[./-]\d{2,4})$/.test(m.replace(/^[\s(]+|[\s)]+$/g, '')) ? m : '[contact]'));
  text = replace(text, AGE, 'age', '');
  text = replace(text, BIRTH_YEAR, 'age', '');
  text = replace(text, MARITAL_WORDS, 'marital', '');
  text = replace(text, GENDER_WORDS, 'gender', '');
  text = text.replace(PRONOUN, (m) => {
    count('gender');
    const n = PRONOUNS[m.toLowerCase()];
    return m[0] === m[0].toUpperCase() ? n[0].toUpperCase() + n.slice(1) : n;
  });

  // "She has" became "They has".
  const VERB: Record<string, string> = { has: 'have', is: 'are', was: 'were', does: 'do' };
  text = text.replace(/\b(They|they) (has|is|was|does)\b/g, (_m, t: string, v: string) => `${t} ${VERB[v]}`);
  text = text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/[ \t]{2,}/g, ' ').trim();
  return { text, removed };
}

/** Same spaces everywhere, for finding a quote in the text it came from. */
export const squash = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();

/** Where a quote is in the text, as "line 12" or "lines 12-14"; null when it is not there word for word. */
export function locate(text: string, quote: string): { from: number; to: number } | null {
  const q = squash(quote);
  if (q.length < 3) return null;
  const lines = text.split('\n');
  // Each start line, joined with the lines after it, until the quote fits.
  for (let i = 0; i < lines.length; i += 1) {
    let joined = '';
    for (let j = i; j < Math.min(lines.length, i + 12); j += 1) {
      joined = squash(`${joined} ${lines[j]}`);
      if (joined.includes(q)) {
        // The quote may start further along: move the start down while it still fits.
        let from = i;
        while (from < j && squash(lines.slice(from + 1, j + 1).join(' ')).includes(q)) from += 1;
        return { from: from + 1, to: j + 1 };
      }
      if (joined.length > q.length + 2000) break;
    }
  }
  return null;
}
