/**
 * Partial edits for rich content (doc pages, issue descriptions) made through MCP: find-and-replace, edits to a
 * section under a heading, and adding at the start or end. They work on the stored source, HTML or Markdown, so an
 * assistant changes one part of a page without re-sending the rest (and without losing what it can't see).
 * Edits apply in order and all-or-nothing: the first one that can't be applied throws and nothing is saved.
 */

export interface TextEdit {
  /** Exact text to find in the stored content. */
  find: string;
  replace: string;
  /** Replace every occurrence; otherwise the text must occur exactly once. */
  all?: boolean;
}

export type SectionAction = 'replace' | 'append' | 'prepend' | 'insert_before' | 'insert_after' | 'delete' | 'rename';

export interface SectionEdit {
  /** Heading text of the section (case and spacing ignored, leading #'s allowed). */
  heading: string;
  action: SectionAction;
  /** New content (Markdown or HTML); for rename, the new heading text. */
  content?: string;
  /** Which one, when several headings have this text (1 = first). */
  occurrence?: number;
}

export interface EditPlan {
  edits?: TextEdit[];
  sections?: SectionEdit[];
  prepend?: string;
  append?: string;
}

export interface Heading {
  level: number;
  text: string;
  /** Where the heading starts and ends, and where its section (body) ends: at the next heading of the same or higher level. */
  start: number;
  end: number;
  sectionEnd: number;
}

/** Whether stored content is HTML (as the web editors save it) rather than Markdown or plain text. */
export function isHtmlContent(s: string): boolean {
  const t = (s ?? '').trim();
  if (!t.startsWith('<')) return false;
  return /^<(p|h[1-6]|div|ul|ol|blockquote|table|pre|hr|img|video|iframe|figure)[\s/>]/i.test(t) || /data-video-block|data-attachment-block/i.test(t);
}

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const looksLikeHtml = (s: string) => /<\/?[a-z][a-z0-9]*\b[^>]*>/i.test(s);
const norm = (s: string) =>
  s
    .replace(/^#+\s*/, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

function count(haystack: string, needle: string): number {
  if (!needle) return 0;
  let n = 0;
  for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + needle.length)) n++;
  return n;
}

/** Headings in HTML (<h1>–<h6>) or Markdown (# … outside code fences), in order. */
export function headingsOf(source: string, html = isHtmlContent(source)): Heading[] {
  const found: Omit<Heading, 'sectionEnd'>[] = [];
  if (html) {
    const re = /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi;
    for (let m = re.exec(source); m; m = re.exec(source)) {
      found.push({ level: Number(m[1]), text: m[2].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim(), start: m.index, end: m.index + m[0].length });
    }
  } else {
    let offset = 0;
    let fence = false;
    for (const line of source.split('\n')) {
      if (/^\s*(```|~~~)/.test(line)) fence = !fence;
      const m = !fence && /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
      if (m) found.push({ level: m[1].length, text: m[2].trim(), start: offset, end: offset + line.length });
      offset += line.length + 1;
    }
  }
  return found.map((h, i) => {
    const next = found.slice(i + 1).find((x) => x.level <= h.level);
    return { ...h, sectionEnd: next ? next.start : source.length };
  });
}

/** Headings as an outline an assistant can target with section edits. */
export function outlineOf(source: string): Array<{ level: number; heading: string; occurrence?: number }> {
  const seen = new Map<string, number>();
  return headingsOf(source).map((h) => {
    const n = (seen.get(norm(h.text)) ?? 0) + 1;
    seen.set(norm(h.text), n);
    return { level: h.level, heading: h.text, ...(n > 1 ? { occurrence: n } : {}) };
  });
}

export class EditError extends Error {}

/**
 * Applies a plan to stored content. `toHtml` turns Markdown into HTML for HTML content (HTML passes through).
 * Returns the new content and a short list of what was done.
 */
export function applyEdits(
  source: string,
  plan: EditPlan,
  toHtml: (s: string) => string,
  opts: { /** Doc pages are always HTML; an empty issue description stays Markdown. */ alwaysHtml?: boolean } = {}
): { content: string; applied: string[] } {
  let out = source ?? '';
  const html = Boolean(opts.alwaysHtml) || isHtmlContent(out);
  const applied: string[] = [];
  /** A block of new content in the document's own format. */
  const block = (s: string) => (html ? toHtml(s) : s.trim());
  /** Joins Markdown/plain blocks with a blank line; HTML blocks need nothing between them. */
  const join = (...parts: string[]) => (html ? parts.join('') : parts.filter((p) => p.trim()).join('\n\n'));

  (plan.edits ?? []).forEach((e, i) => {
    if (!e.find) throw new EditError(`Edit ${i + 1}: "find" is empty`);
    // HTML stores &, < and > as entities, so text copied from the page's plain text may need them.
    const candidates = html ? [e.find, escapeHtml(e.find)] : [e.find];
    const find = candidates.find((c) => count(out, c) > 0);
    if (!find) {
      throw new EditError(
        `Edit ${i + 1}: could not find ${JSON.stringify(e.find.slice(0, 120))}.` +
          (html ? ' The content is stored as HTML: read it with format "html" and copy the exact text, which must not cross formatting tags.' : '')
      );
    }
    const n = count(out, find);
    if (n > 1 && !e.all) throw new EditError(`Edit ${i + 1}: ${JSON.stringify(e.find.slice(0, 120))} occurs ${n} times. Add more surrounding text, or set all: true.`);
    const replacement = html && !looksLikeHtml(e.replace) ? escapeHtml(e.replace) : e.replace;
    out = out.split(find).join(replacement);
    applied.push(`replaced ${n} occurrence${n === 1 ? '' : 's'} of ${JSON.stringify(e.find.slice(0, 60))}`);
  });

  (plan.sections ?? []).forEach((s, i) => {
    const wanted = norm(s.heading);
    const matches = headingsOf(out, html).filter((h) => norm(h.text) === wanted);
    if (!matches.length) {
      const all = headingsOf(out, html).map((h) => h.text);
      throw new EditError(`Section ${i + 1}: no heading "${s.heading}".${all.length ? ` Headings: ${all.slice(0, 30).join(' | ')}` : ' The content has no headings.'}`);
    }
    if (matches.length > 1 && !s.occurrence) throw new EditError(`Section ${i + 1}: ${matches.length} headings are called "${s.heading}". Pass occurrence (1 = first).`);
    const h = matches[(s.occurrence ?? 1) - 1];
    if (!h) throw new EditError(`Section ${i + 1}: there is no occurrence ${s.occurrence} of "${s.heading}"`);
    const needsContent = s.action !== 'delete';
    if (needsContent && !(s.content ?? '').trim()) throw new EditError(`Section ${i + 1}: ${s.action} needs content`);
    const before = out.slice(0, h.start);
    const heading = out.slice(h.start, h.end);
    const body = out.slice(h.end, h.sectionEnd);
    const after = out.slice(h.sectionEnd);
    const content = s.content ?? '';
    switch (s.action) {
      case 'replace':
        out = html ? before + heading + block(content) + after : join(before.trimEnd(), heading, block(content), after.trimStart());
        break;
      case 'append':
      case 'insert_after':
        // Append goes at the end of the section's body; insert_after starts a new block after the whole section,
        // which is the same place, so both land before the next heading of the same or higher level.
        out = html ? before + heading + body + block(content) + after : join(before.trimEnd(), `${heading}${body.trimEnd() ? `\n${body.trim()}` : ''}`, block(content), after.trimStart());
        break;
      case 'prepend':
        out = html ? before + heading + block(content) + body + after : join(before.trimEnd(), heading, block(content), body.trim(), after.trimStart());
        break;
      case 'insert_before':
        out = html ? before + block(content) + heading + body + after : join(before.trimEnd(), block(content), `${heading}${body.trimEnd() ? `\n${body.trim()}` : ''}`, after.trimStart());
        break;
      case 'delete':
        out = html ? before + after : join(before.trimEnd(), after.trimStart());
        break;
      case 'rename': {
        const text = content.replace(/^#+\s*/, '').trim();
        const renamed = html ? heading.replace(/(<h[1-6]\b[^>]*>)[\s\S]*?(<\/h[1-6]>)$/i, `$1${escapeHtml(text)}$2`) : `${'#'.repeat(h.level)} ${text}`;
        out = before + renamed + body + after;
        break;
      }
      default:
        throw new EditError(`Section ${i + 1}: unknown action ${String(s.action)}`);
    }
    applied.push(`${s.action} section "${h.text}"`);
  });

  if (plan.prepend?.trim()) {
    out = join(block(plan.prepend), html ? out : out.trim());
    applied.push('added content at the start');
  }
  if (plan.append?.trim()) {
    out = join(html ? out : out.trim(), block(plan.append));
    applied.push('added content at the end');
  }
  if (!applied.length) throw new EditError('Nothing to change: pass edits, sections, prepend or append');
  return { content: out, applied };
}
