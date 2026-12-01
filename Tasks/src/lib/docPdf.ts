import { jsPDF } from 'jspdf';

/**
 * Doc pages → PDF with real, selectable text (not screenshots).
 *
 * Walks the page HTML (the rich-text editor's output: headings, paragraphs, bold/italic/underline/strike/code,
 * links, bullet/numbered/task lists, quotes, code blocks, tables, images, rules) and lays it out with jsPDF,
 * breaking pages between lines. Each doc page starts on a new PDF page.
 *
 * Limits: the built-in PDF fonts cover Latin text; emoji are dropped and other scripts may not show.
 */

export type DocPdfPage = {
  title: string;
  content: string;
  /** Shown under the title, e.g. "Space · Updated 30 Nov 2026 by Ana". */
  meta?: string;
  /** 0 = top level; sub-pages are indented in the contents list. */
  depth?: number;
};

type RGB = [number, number, number];
const INK: RGB = [17, 24, 39];
const BODY: RGB = [40, 46, 58];
const MUTED: RGB = [107, 114, 128];
const RULE: RGB = [220, 224, 230];
const LINK: RGB = [37, 99, 235];
const CODE_BG: RGB = [243, 244, 246];

const PAGE_W = 595.28; // A4, points
const PAGE_H = 841.89;
const MARGIN = 50;
const CONTENT_W = PAGE_W - MARGIN * 2;
const BOTTOM = PAGE_H - MARGIN - 16; // room for the footer
const BASE = 10.5;

type Style = { bold?: boolean; italic?: boolean; code?: boolean; underline?: boolean; strike?: boolean; link?: string; color?: RGB };
type Run = { text: string; style: Style } | { br: true };

/** Drop characters the standard PDF fonts can't draw (emoji, symbols outside Latin-1 punctuation). */
function clean(s: string): string {
  return s
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/…/g, '...')
    .replace(/\u00A0/g, ' ')
    .replace(/[\u{1F000}-\u{1FFFF}\u{2600}-\u{27BF}]|\u{FE0F}|\u{200D}/gu, '');
}

/** Fetch an image as a PNG/JPEG data URL jsPDF can embed (any browser-readable format; null on failure). */
async function imageData(src: string): Promise<{ data: string; w: number; h: number } | null> {
  try {
    const res = await fetch(src, { credentials: 'include' });
    if (!res.ok) return null;
    const bitmap = await createImageBitmap(await res.blob());
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0);
    return { data: canvas.toDataURL('image/jpeg', 0.9), w: bitmap.width, h: bitmap.height };
  } catch {
    return null;
  }
}

class Writer {
  doc = new jsPDF({ unit: 'pt', format: 'a4' });
  y = MARGIN;
  images = new Map<string, { data: string; w: number; h: number } | null>();

  newPage() {
    this.doc.addPage();
    this.y = MARGIN;
  }

  ensure(h: number) {
    if (this.y + h > BOTTOM) this.newPage();
  }

  font(style: Style, size: number) {
    const f = style.code ? 'courier' : 'helvetica';
    const s = style.bold && style.italic ? 'bolditalic' : style.bold ? 'bold' : style.italic ? 'italic' : 'normal';
    this.doc.setFont(f, s);
    this.doc.setFontSize(size);
  }

  /** Lay out inline runs, wrapping on spaces, with mixed styles. */
  runs(runs: Run[], x: number, width: number, size: number, color: RGB = BODY, lineGap = 1.45) {
    const lh = size * lineGap;
    type Piece = { text: string; style: Style; w: number };
    const lines: Piece[][] = [[]];
    let lineW = 0;
    const push = (p: Piece) => {
      lines[lines.length - 1].push(p);
      lineW += p.w;
    };
    for (const r of runs) {
      if ('br' in r) {
        lines.push([]);
        lineW = 0;
        continue;
      }
      // Words keep their trailing space so spacing survives style changes.
      for (const word of clean(r.text).split(/(?<=\s)/)) {
        if (!word) continue;
        this.font(r.style, size);
        let w = this.doc.getTextWidth(word);
        if (lineW + w > width && lineW > 0 && word.trim()) {
          lines.push([]);
          lineW = 0;
        }
        if (!lineW && !word.trim()) continue; // no leading spaces on a line
        if (w > width) {
          // A single word longer than the line: break it by characters.
          let chunk = '';
          for (const ch of word) {
            if (this.doc.getTextWidth(chunk + ch) > width - lineW && chunk) {
              push({ text: chunk, style: r.style, w: this.doc.getTextWidth(chunk) });
              lines.push([]);
              lineW = 0;
              chunk = '';
            }
            chunk += ch;
          }
          w = this.doc.getTextWidth(chunk);
          push({ text: chunk, style: r.style, w });
        } else push({ text: word, style: r.style, w });
      }
    }
    const same = (a: Style, b: Style) => a.bold === b.bold && a.italic === b.italic && a.code === b.code && a.underline === b.underline && a.strike === b.strike && a.link === b.link && a.color === b.color;
    for (const raw of lines) {
      // One text run per style on a line: better copy and paste, smaller files.
      const line: Piece[] = [];
      for (const p of raw) {
        const last = line[line.length - 1];
        if (last && same(last.style, p.style)) {
          last.text += p.text;
          last.w += p.w;
        } else line.push({ ...p });
      }
      this.ensure(lh);
      let cx = x;
      const base = this.y + size;
      for (const p of line) {
        this.font(p.style, size);
        const c = p.style.link ? LINK : p.style.color ?? color;
        this.doc.setTextColor(...c);
        if (p.style.code && p.text.trim()) {
          this.doc.setFillColor(...CODE_BG);
          this.doc.rect(cx - 1, base - size * 0.85, this.doc.getTextWidth(p.text.trimEnd()) + 2, size * 1.1, 'F');
        }
        this.doc.text(p.text, cx, base);
        const tw = this.doc.getTextWidth(p.text.trimEnd());
        if (p.style.link) this.doc.link(cx, base - size, tw, size * 1.2, { url: p.style.link });
        if (p.style.underline || p.style.link || p.style.strike) {
          this.doc.setDrawColor(...c);
          this.doc.setLineWidth(0.5);
          const ly = p.style.strike ? base - size * 0.3 : base + 1.5;
          this.doc.line(cx, ly, cx + tw, ly);
        }
        cx += p.w;
      }
      this.y += lh;
    }
  }
}

const BLOCK = new Set(['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'PRE', 'TABLE', 'HR', 'IMG', 'DIV', 'FIGURE', 'SECTION']);

/** Inline runs of a node (stops at nested lists, which are laid out as their own blocks). */
function inlineRuns(node: Node, style: Style = {}, out: Run[] = []): Run[] {
  node.childNodes.forEach((n) => {
    if (n.nodeType === Node.TEXT_NODE) {
      const t = (n.textContent ?? '').replace(/\s+/g, ' ');
      if (t) out.push({ text: t, style });
      return;
    }
    if (!(n instanceof HTMLElement)) return;
    const tag = n.tagName;
    if (tag === 'UL' || tag === 'OL' || tag === 'TABLE' || tag === 'PRE' || tag === 'IMG') return;
    if (tag === 'BR') return void out.push({ br: true });
    const s: Style = { ...style };
    if (tag === 'STRONG' || tag === 'B' || /^H[1-6]$/.test(tag)) s.bold = true;
    if (tag === 'EM' || tag === 'I') s.italic = true;
    if (tag === 'U') s.underline = true;
    if (tag === 'S' || tag === 'DEL' || tag === 'STRIKE') s.strike = true;
    if (tag === 'CODE') s.code = true;
    if (tag === 'A' && n.getAttribute('href')) s.link = (n as HTMLAnchorElement).href;
    inlineRuns(n, s, out);
    if (tag === 'P' || tag === 'DIV') out.push({ br: true });
  });
  // Trim a trailing break.
  while (out.length && 'br' in out[out.length - 1]) out.pop();
  return out;
}

const HEADING: Record<string, number> = { H1: 20, H2: 16, H3: 13.5, H4: 12, H5: 11, H6: 10.5 };

async function blocks(w: Writer, parent: Element, x: number, width: number): Promise<void> {
  // Group loose inline content between blocks into paragraphs.
  let loose: Node[] = [];
  const flush = () => {
    if (!loose.length) return;
    const holder = document.createElement('p');
    loose.forEach((n) => holder.appendChild(n.cloneNode(true)));
    loose = [];
    const runs = inlineRuns(holder);
    if (runs.some((r) => 'text' in r && r.text.trim())) {
      w.runs(runs, x, width, BASE);
      w.y += BASE * 0.5;
    }
  };
  for (const n of Array.from(parent.childNodes)) {
    if (!(n instanceof HTMLElement) || !BLOCK.has(n.tagName)) {
      loose.push(n);
      continue;
    }
    flush();
    await block(w, n, x, width);
  }
  flush();
}

async function block(w: Writer, el: HTMLElement, x: number, width: number): Promise<void> {
  const tag = el.tagName;
  if (HEADING[tag]) {
    const size = HEADING[tag];
    w.y += size * 0.5;
    w.ensure(size * 3); // keep a heading with the line after it
    w.runs(inlineRuns(el, { bold: true }), x, width, size, INK, 1.3);
    w.y += size * 0.25;
    return;
  }
  if (tag === 'P') {
    const runs = inlineRuns(el);
    if (!runs.length) return void (w.y += BASE * 0.8);
    w.runs(runs, x, width, BASE);
    w.y += BASE * 0.55;
    return;
  }
  if (tag === 'UL' || tag === 'OL') {
    const start = Number(el.getAttribute('start') || 1);
    let i = 0;
    for (const li of Array.from(el.children).filter((c) => c.tagName === 'LI') as HTMLElement[]) {
      const task = el.getAttribute('data-type') === 'taskList' || li.getAttribute('data-type') === 'taskItem';
      const checked = li.getAttribute('data-checked') === 'true';
      const marker = task ? '' : tag === 'OL' ? `${start + i}.` : '•';
      i++;
      w.ensure(BASE * 1.5);
      const my = w.y + BASE;
      w.doc.setTextColor(...MUTED);
      w.font({}, BASE);
      if (task) {
        w.doc.setDrawColor(...MUTED);
        w.doc.setLineWidth(0.7);
        w.doc.rect(x + 2, my - BASE * 0.78, BASE * 0.8, BASE * 0.8);
        if (checked) w.doc.text('x', x + 3.4, my - 0.6);
      } else w.doc.text(marker, x + 2, my);
      const indent = 16;
      const content = li.querySelector(':scope > div') ?? li; // task items wrap their text in a div
      const runs = inlineRuns(content, checked ? { strike: true, color: MUTED } : {});
      if (runs.length) w.runs(runs, x + indent, width - indent, BASE);
      else w.y += BASE * 1.45;
      for (const nested of Array.from(content.querySelectorAll(':scope > ul, :scope > ol, :scope > pre, :scope > table, :scope > blockquote')) as HTMLElement[]) {
        await block(w, nested, x + indent, width - indent);
      }
      w.y += 2;
    }
    w.y += BASE * 0.4;
    return;
  }
  if (tag === 'BLOCKQUOTE') {
    const top = w.y;
    const startPage = w.doc.getNumberOfPages();
    await blocks(w, el, x + 14, width - 14);
    if (w.doc.getNumberOfPages() === startPage) {
      w.doc.setDrawColor(...RULE);
      w.doc.setLineWidth(3);
      w.doc.line(x + 3, top + 2, x + 3, w.y - 4);
    }
    return;
  }
  if (tag === 'PRE') {
    const size = 9;
    const lh = size * 1.4;
    w.font({ code: true }, size);
    const lines = (el.textContent ?? '').replace(/\t/g, '  ').split('\n').flatMap((l) => (w.doc.splitTextToSize(clean(l) || ' ', width - 16) as string[]));
    w.y += 2;
    for (let i = 0; i < lines.length; i++) {
      w.ensure(lh + 6);
      w.doc.setFillColor(...CODE_BG);
      w.doc.rect(x, w.y, width, lh + (i === 0 ? 4 : 0) + (i === lines.length - 1 ? 4 : 0), 'F');
      w.font({ code: true }, size);
      w.doc.setTextColor(...INK);
      w.doc.text(lines[i], x + 8, w.y + size + (i === 0 ? 4 : 0));
      w.y += lh + (i === 0 ? 4 : 0);
    }
    w.y += BASE * 0.9;
    return;
  }
  if (tag === 'HR') {
    w.ensure(14);
    w.doc.setDrawColor(...RULE);
    w.doc.setLineWidth(0.8);
    w.doc.line(x, w.y + 6, x + width, w.y + 6);
    w.y += 14;
    return;
  }
  if (tag === 'IMG') {
    const src = (el as HTMLImageElement).src;
    if (!w.images.has(src)) w.images.set(src, await imageData(src));
    const img = w.images.get(src);
    if (!img) {
      w.runs([{ text: `[image: ${el.getAttribute('alt') || src.split('/').pop() || 'not available'}]`, style: { italic: true, color: MUTED } }], x, width, BASE);
      return;
    }
    let iw = Math.min(width, img.w * 0.75);
    let ih = (img.h / img.w) * iw;
    const maxH = BOTTOM - MARGIN;
    if (ih > maxH) {
      ih = maxH;
      iw = (img.w / img.h) * ih;
    }
    w.ensure(ih + 6);
    w.doc.addImage(img.data, 'JPEG', x, w.y, iw, ih);
    w.y += ih + 8;
    return;
  }
  if (tag === 'TABLE') {
    await table(w, el as HTMLTableElement, x, width);
    return;
  }
  // DIV, FIGURE, SECTION, LI outside a list: lay out their children.
  await blocks(w, el, x, width);
}

async function table(w: Writer, el: HTMLTableElement, x: number, width: number) {
  const rows = Array.from(el.rows);
  const cols = Math.max(1, ...rows.map((r) => Array.from(r.cells).reduce((s, c) => s + (c.colSpan || 1), 0)));
  const colW = width / cols;
  const size = 9.5;
  const pad = 5;
  w.y += 2;
  for (const row of rows) {
    // Measure the row: each cell's text wrapped to its width.
    const cells = Array.from(row.cells).map((c) => {
      const header = c.tagName === 'TH';
      w.font({ bold: header }, size);
      const text = clean((c.textContent ?? '').replace(/\s+/g, ' ').trim());
      const span = c.colSpan || 1;
      const lines = w.doc.splitTextToSize(text || ' ', colW * span - pad * 2) as string[];
      return { header, lines, span };
    });
    const h = Math.max(...cells.map((c) => c.lines.length)) * size * 1.35 + pad * 2;
    w.ensure(Math.min(h, BOTTOM - MARGIN));
    let cx = x;
    for (const c of cells) {
      const cw = colW * c.span;
      if (c.header) {
        w.doc.setFillColor(...CODE_BG);
        w.doc.rect(cx, w.y, cw, h, 'F');
      }
      w.doc.setDrawColor(...RULE);
      w.doc.setLineWidth(0.6);
      w.doc.rect(cx, w.y, cw, h);
      w.font({ bold: c.header }, size);
      w.doc.setTextColor(...(c.header ? INK : BODY));
      c.lines.forEach((l, i) => w.doc.text(l, cx + pad, w.y + pad + size + i * size * 1.35));
      cx += cw;
    }
    w.y += h;
  }
  w.y += BASE;
}

/** Build the PDF and start the download. */
export async function downloadDocsPdf(pages: DocPdfPage[], opts: { fileName: string; title?: string }) {
  const w = new Writer();
  w.doc.setProperties({ title: opts.title ?? pages[0]?.title ?? 'Docs' });

  // Several pages: a contents list first.
  if (pages.length > 1) {
    w.runs([{ text: opts.title ?? 'Docs', style: { bold: true } }], MARGIN, CONTENT_W, 22, INK, 1.3);
    w.runs([{ text: `${pages.length} pages · exported ${new Date().toLocaleDateString()}`, style: {} }], MARGIN, CONTENT_W, 10, MUTED);
    w.y += 12;
    pages.forEach((p, i) => {
      const indent = Math.min(p.depth ?? 0, 6) * 14;
      w.runs([{ text: `${i + 1}.  ${p.title}`, style: { bold: !p.depth } }], MARGIN + indent, CONTENT_W - indent, 10.5, BODY, 1.6);
    });
  }

  for (const [i, p] of pages.entries()) {
    if (i > 0 || pages.length > 1) w.newPage();
    w.runs([{ text: p.title || 'Untitled', style: { bold: true } }], MARGIN, CONTENT_W, 22, INK, 1.25);
    if (p.meta) w.runs([{ text: p.meta, style: {} }], MARGIN, CONTENT_W, 9.5, MUTED);
    w.y += 4;
    w.doc.setDrawColor(...RULE);
    w.doc.setLineWidth(0.8);
    w.doc.line(MARGIN, w.y, PAGE_W - MARGIN, w.y);
    w.y += 14;
    const body = new DOMParser().parseFromString(`<body>${p.content || ''}</body>`, 'text/html').body;
    await blocks(w, body, MARGIN, CONTENT_W);
  }

  // Footer: title and page numbers.
  const total = w.doc.getNumberOfPages();
  for (let n = 1; n <= total; n++) {
    w.doc.setPage(n);
    w.font({}, 8);
    w.doc.setTextColor(...MUTED);
    w.doc.text(clean(opts.title ?? pages[0]?.title ?? ''), MARGIN, PAGE_H - MARGIN + 10, { maxWidth: CONTENT_W - 60 });
    w.doc.text(`${n} / ${total}`, PAGE_W - MARGIN, PAGE_H - MARGIN + 10, { align: 'right' });
  }
  const safe = opts.fileName.replace(/[\\/:*?"<>|]+/g, '-').replace(/\s+/g, ' ').trim().slice(0, 120) || 'docs';
  w.doc.save(safe.toLowerCase().endsWith('.pdf') ? safe : `${safe}.pdf`);
}
