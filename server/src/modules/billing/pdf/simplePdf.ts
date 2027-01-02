/**
 * A small PDF writer for documents the server makes (AUT-155): A4 pages, text, lines, filled boxes and JPEG or PNG
 * pictures.
 *
 * Text is drawn with Noto Sans fonts that ship with the server (server/fonts, AUT-310): Latin, Greek and Cyrillic,
 * Malayalam, Devanagari, Tamil and Arabic, with currency symbols such as the rupee sign. Each run of text is shaped
 * with fontkit, so Indic vowel signs and conjuncts and joined Arabic letters come out as they should, and only the
 * letters a document uses are embedded. Characters no font has are written as "?".
 *
 * If the fonts can't be read, the writer falls back to the built-in Helvetica fonts, which hold Latin-1 only.
 */
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import * as fontkit from 'fontkit';
import { PNG } from 'pngjs';
import crypto from 'crypto';
import { objectKey, PDF_PERMISSIONS, rc4, securityValues } from '../../../utils/simplePdf';

export type Font = 'regular' | 'bold';
export type Rgb = [number, number, number];

/** Helvetica and Helvetica-Bold advance widths (per 1000 units) for characters 32 to 126, from the standard AFM files. */
const W_REG = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];
const W_BOLD = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611,
  975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556,
  333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
];

/** Latin-1 only; anything else becomes "?". Tabs and line breaks become spaces. Used when the Noto fonts can't be read. */
export function toWinAnsi(text: string): string {
  let out = '';
  for (const ch of String(text ?? '')) {
    const c = ch.codePointAt(0)!;
    if (c === 9 || c === 10 || c === 13) out += ' ';
    else if (c === 0x2013 || c === 0x2014) out += '-';
    else if (c === 0x2018 || c === 0x2019) out += "'";
    else if (c === 0x201c || c === 0x201d) out += '"';
    else if (c === 0x2022) out += '-';
    else if (c >= 32 && c <= 126) out += ch;
    else if (c >= 160 && c <= 255) out += ch;
    else out += '?';
  }
  return out;
}

function helveticaWidth(text: string, size: number, font: Font): number {
  const table = font === 'bold' ? W_BOLD : W_REG;
  let w = 0;
  for (const ch of toWinAnsi(text)) {
    const c = ch.charCodeAt(0);
    w += c >= 32 && c <= 126 ? table[c - 32] : 556;
  }
  return (w * size) / 1000;
}

/* ---------- Unicode fonts (AUT-310) ---------- */

/** Font files, in the order a character looks for a font that has it. Latin comes first. */
const FAMILIES = ['NotoSans', 'NotoSansMalayalam', 'NotoSansDevanagari', 'NotoSansTamil', 'NotoSansArabic'];
const FONT_DIR = process.env.PDF_FONT_DIR || path.resolve(__dirname, '../../../../fonts');

type Face = { font: fontkit.Font; key: string; scale: number };
let faces: Record<Font, Face[]> | null | undefined;

/** The Noto faces, read once; null when they can't be read (the Helvetica fallback is used then). */
function loadFaces(): Record<Font, Face[]> | null {
  if (faces !== undefined) return faces;
  try {
    const read = (weight: Font) =>
      FAMILIES.map((family, i) => {
        const file = path.join(FONT_DIR, `${family}_${weight === 'bold' ? '700Bold' : '400Regular'}.ttf`);
        const font = fontkit.create(fs.readFileSync(file)) as fontkit.Font;
        return { font, key: `${weight[0]}${i}`, scale: 1000 / font.unitsPerEm };
      });
    faces = { regular: read('regular'), bold: read('bold') };
  } catch (err) {
    console.warn('[pdf] The Noto fonts could not be read; PDFs use Helvetica (Latin-1 only):', (err as Error).message);
    faces = null;
  }
  return faces;
}

/** For tests: forget the loaded fonts, or pretend they are missing. */
export function resetPdfFonts(missing = false) {
  faces = missing ? null : undefined;
  layoutCache.clear();
}

/** True when PDFs can show every character of the text (always false for non-Latin-1 text on the Helvetica fallback). */
export function canShowText(text: string): boolean {
  const set = loadFaces();
  if (!set) return toWinAnsi(text) === String(text ?? '').replace(/[\t\r\n]/g, ' ');
  return [...String(text ?? '')].every((ch) => /\s/.test(ch) || set.regular.some((f) => f.font.hasGlyphForCodePoint(ch.codePointAt(0)!)));
}

const RTL = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufeff]/u;
/** Characters that stay in the font of the text around them: spaces, marks, joiners and punctuation. */
const STICKY = /[\s\p{M}\p{P}\u200c\u200d]/u;

type Run = { face: Face; text: string };

/** Splits text into runs that one font can show, in reading order for a left-to-right line. */
function splitRuns(text: string, set: Face[]): Run[] {
  const runs: Run[] = [];
  for (const raw of String(text ?? '').replace(/[\t\r\n]/g, ' ')) {
    const cp = raw.codePointAt(0)!;
    const cur = runs[runs.length - 1];
    let face: Face | undefined;
    let ch = raw;
    if (cur && STICKY.test(ch) && (cp === 0x200c || cp === 0x200d || cur.face.font.hasGlyphForCodePoint(cp))) face = cur.face;
    else face = set.find((f) => f.font.hasGlyphForCodePoint(cp));
    if (!face) {
      ch = '?';
      face = set[0];
    }
    if (cur && cur.face === face) cur.text += ch;
    else runs.push({ face, text: ch });
  }
  // A line that starts with right-to-left letters reads from the right: its runs go in reverse.
  const firstStrong = [...String(text ?? '')].find((c) => /\p{L}/u.test(c));
  if (!firstStrong || !RTL.test(firstStrong)) return runs;
  // Spaces at the ends of a left-to-right run (numbers, Latin words) go on their own, so they stay between the words.
  const split: Run[] = [];
  for (const run of runs) {
    if (RTL.test(run.text)) {
      split.push(run);
      continue;
    }
    const m = /^(\s*)(.*?)(\s*)$/su.exec(run.text)!;
    for (const t of [m[1], m[2], m[3]]) if (t) split.push({ face: run.face, text: t });
  }
  return split.reverse();
}

type Laid = { face: Face; glyphs: fontkit.Glyph[]; positions: fontkit.GlyphPosition[]; width: number };
/**
 * fontkit's shaping of the text. Some Noto Malayalam words with a chandrakkala (്, as in മുഹമ്മദ്) make fontkit
 * crash in the font's above-base mark positioning (a mark with no anchor, AUT-399). Those are shaped again without
 * that one feature, so the letters still join and the mark sits at its default place instead of the PDF failing.
 */
function layoutRun(face: Face, text: string): fontkit.GlyphRun {
  try {
    return face.font.layout(text);
  } catch {
    return face.font.layout(text, { abvm: false });
  }
}

const layoutCache = new Map<string, Laid[]>();

/** Shapes the text: each run's glyphs and their positions, in font units, and the total width per 1000 units. */
function shape(text: string, font: Font, set: Record<Font, Face[]>): Laid[] {
  const key = `${font}\u0000${text}`;
  const hit = layoutCache.get(key);
  if (hit) return hit;
  const out = splitRuns(text, set[font]).map(({ face, text: t }) => {
    const run = layoutRun(face, t);
    const width = run.positions.reduce((s, p) => s + p.xAdvance, 0) * face.scale;
    return { face, glyphs: run.glyphs, positions: run.positions, width };
  });
  if (layoutCache.size > 5000) layoutCache.clear();
  layoutCache.set(key, out);
  return out;
}

export function textWidth(text: string, size: number, font: Font = 'regular'): number {
  const set = loadFaces();
  if (!set) return helveticaWidth(text, size, font);
  return (shape(String(text ?? ''), font, set).reduce((s, r) => s + r.width, 0) * size) / 1000;
}

const graphemes = (text: string): string[] => {
  const Seg = (Intl as unknown as { Segmenter?: new (l?: string, o?: { granularity: string }) => { segment(t: string): Iterable<{ segment: string }> } }).Segmenter;
  return Seg ? [...new Seg(undefined, { granularity: 'grapheme' }).segment(text)].map((s) => s.segment) : [...text];
};

/** Splits text into lines no wider than `width`, breaking at spaces (and inside a word only when it can't fit). */
export function wrapText(text: string, width: number, size: number, font: Font = 'regular'): string[] {
  const out: string[] = [];
  for (const para of String(text ?? '').split(/\r?\n/)) {
    let line = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word;
      if (textWidth(next, size, font) <= width) {
        line = next;
        continue;
      }
      if (line) out.push(line);
      // Too long for a line by itself: cut between letters (whole letters with their vowel signs), never inside one.
      let rest = graphemes(word);
      while (rest.length > 1 && textWidth(rest.join(''), size, font) > width) {
        let cut = rest.length - 1;
        while (cut > 1 && textWidth(rest.slice(0, cut).join(''), size, font) > width) cut--;
        out.push(rest.slice(0, cut).join(''));
        rest = rest.slice(cut);
      }
      line = rest.join('');
    }
    out.push(line);
  }
  return out;
}

/** A PDF text string: Latin-1 as (literal), anything else as UTF-16 with a byte-order mark. */
function pdfString(text: string): string {
  const t = String(text ?? '');
  if (/^[\x20-\x7e\xa0-\xff]*$/.test(t)) return `(${t.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')})`;
  const be = Buffer.from(t, 'utf16le').swap16();
  return `<FEFF${be.toString('hex').toUpperCase()}>`;
}

const hex4 = (n: number) => n.toString(16).toUpperCase().padStart(4, '0');

/** The glyphs one document uses from one font: its subset, new glyph numbers, widths and the text each one stands for. */
type UsedFace = { face: Face; name: string; subset: fontkit.Subset; widths: Map<number, number>; unicode: Map<number, string> };

function esc(text: string): string {
  return toWinAnsi(text).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

const num = (n: number) => (Math.round(n * 100) / 100).toString();
const rgb = (c: Rgb) => c.map((v) => num(v / 255)).join(' ');

export type PdfImage = { width: number; height: number; dict: string; data: Buffer };

/** Reads a JPEG's size and colour channels so it can be embedded as is. */
function jpegImage(buf: Buffer): PdfImage | null {
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) return null;
    const marker = buf[i + 1];
    const len = buf.readUInt16BE(i + 2);
    // Start-of-frame markers carry height, width and component count.
    if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
      const height = buf.readUInt16BE(i + 5);
      const width = buf.readUInt16BE(i + 7);
      const comps = buf[i + 9];
      const cs = comps === 1 ? '/DeviceGray' : comps === 4 ? '/DeviceCMYK' : '/DeviceRGB';
      return { width, height, data: buf, dict: `/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace ${cs} /BitsPerComponent 8 /Filter /DCTDecode${comps === 4 ? ' /Decode [1 0 1 0 1 0 1 0]' : ''}` };
    }
    i += 2 + len;
  }
  return null;
}

/**
 * Embeds an 8-bit PNG. Grey and RGB pictures pass their compressed data straight through; pictures with transparency
 * are unfiltered here so their colour and alpha can be split into the picture and its soft mask.
 */
function pngImage(buf: Buffer): (PdfImage & { mask?: PdfImage }) | null {
  if (buf.length < 33 || buf.readUInt32BE(0) !== 0x89504e47) return null;
  let i = 8;
  let width = 0;
  let height = 0;
  let depth = 0;
  let type = 0;
  let interlace = 0;
  const idat: Buffer[] = [];
  while (i + 8 <= buf.length) {
    const len = buf.readUInt32BE(i);
    const name = buf.toString('latin1', i + 4, i + 8);
    const data = buf.subarray(i + 8, i + 8 + len);
    if (name === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      depth = data[8];
      type = data[9];
      interlace = data[12];
    } else if (name === 'IDAT') idat.push(data);
    else if (name === 'IEND') break;
    i += 12 + len;
  }
  if (!width || !height) return null;
  // Palette, 16-bit, fewer than 8 bits and interlaced pictures are decoded in full (AUT-310).
  if (depth !== 8 || interlace !== 0 || ![0, 2, 4, 6].includes(type)) return decodedPng(buf);
  const compressed = Buffer.concat(idat);
  if (type === 0 || type === 2) {
    const colors = type === 2 ? 3 : 1;
    return {
      width,
      height,
      data: compressed,
      dict: `/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /${colors === 3 ? 'DeviceRGB' : 'DeviceGray'} /BitsPerComponent 8 /Filter /FlateDecode /DecodeParms << /Predictor 15 /Colors ${colors} /BitsPerComponent 8 /Columns ${width} >>`,
    };
  }
  // Grey or RGB with alpha: undo the PNG row filters, then split colour from alpha.
  const channels = type === 6 ? 4 : 2;
  const raw = zlib.inflateSync(compressed);
  const stride = width * channels;
  const pixels = Buffer.alloc(stride * height);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = pixels.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? out[x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      let v = row[x];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[x] = v & 0xff;
    }
    prev = out;
  }
  const colors = channels - 1;
  const color = Buffer.alloc(width * height * colors);
  const alpha = Buffer.alloc(width * height);
  for (let p = 0; p < width * height; p++) {
    for (let k = 0; k < colors; k++) color[p * colors + k] = pixels[p * channels + k];
    alpha[p] = pixels[p * channels + colors];
  }
  return {
    width,
    height,
    data: zlib.deflateSync(color),
    dict: `/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /${colors === 3 ? 'DeviceRGB' : 'DeviceGray'} /BitsPerComponent 8 /Filter /FlateDecode`,
    mask: { width, height, data: zlib.deflateSync(alpha), dict: `/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode` },
  };
}

/** Any other PNG: decoded to colour and alpha; the alpha becomes a soft mask only when some pixel is see-through. */
function decodedPng(buf: Buffer): (PdfImage & { mask?: PdfImage }) | null {
  const png = PNG.sync.read(buf);
  const { width, height, data } = png;
  const color = Buffer.alloc(width * height * 3);
  const alpha = Buffer.alloc(width * height);
  let seeThrough = false;
  for (let p = 0; p < width * height; p++) {
    color[p * 3] = data[p * 4];
    color[p * 3 + 1] = data[p * 4 + 1];
    color[p * 3 + 2] = data[p * 4 + 2];
    alpha[p] = data[p * 4 + 3];
    if (alpha[p] !== 255) seeThrough = true;
  }
  const dict = (cs: string) => `/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /${cs} /BitsPerComponent 8 /Filter /FlateDecode`;
  return {
    width,
    height,
    data: zlib.deflateSync(color),
    dict: dict('DeviceRGB'),
    ...(seeThrough ? { mask: { width, height, data: zlib.deflateSync(alpha), dict: dict('DeviceGray') } } : {}),
  };
}

/** A JPEG or PNG ready to draw, or null for anything else (the document is made without it). */
export function loadImage(buf: Buffer | null | undefined): (PdfImage & { mask?: PdfImage }) | null {
  if (!buf || buf.length < 4) return null;
  try {
    if (buf[0] === 0xff && buf[1] === 0xd8) return jpegImage(buf);
    if (buf[0] === 0x89 && buf[1] === 0x50) return pngImage(buf);
  } catch {
    return null;
  }
  return null;
}

/**
 * Pages are A4 in points (595 by 842), drawn top-down: `y` counts from the top edge, as on screen. Text is placed by
 * its baseline.
 */
export class SimplePdf {
  readonly width = 595.28;
  readonly height = 841.89;
  private pages: string[][] = [];
  private current = 0;
  private images: (PdfImage & { mask?: PdfImage })[] = [];
  private used = new Map<string, UsedFace>();

  constructor() {
    this.addPage();
  }

  get pageCount() {
    return this.pages.length;
  }

  addPage() {
    this.pages.push([]);
    this.current = this.pages.length - 1;
  }

  /** Draws on each page in turn (for footers and page numbers, once the page count is known). */
  forEachPage(draw: (index: number) => void) {
    const was = this.current;
    for (let i = 0; i < this.pages.length; i++) {
      this.current = i;
      draw(i);
    }
    this.current = was;
  }

  private get ops() {
    return this.pages[this.current];
  }

  text(x: number, y: number, text: string, opts: { size?: number; font?: Font; color?: Rgb; align?: 'left' | 'right' | 'center' } = {}) {
    const size = opts.size ?? 10;
    const font = opts.font ?? 'regular';
    const w = textWidth(text, size, font);
    const left = opts.align === 'right' ? x - w : opts.align === 'center' ? x - w / 2 : x;
    const set = loadFaces();
    if (!set) {
      this.ops.push(`BT /${font === 'bold' ? 'F2' : 'F1'} ${num(size)} Tf ${rgb(opts.color ?? [33, 33, 33])} rg ${num(left)} ${num(this.height - y)} Td (${esc(text)}) Tj ET`);
      return;
    }
    const base = this.height - y;
    const parts: string[] = [`BT ${rgb(opts.color ?? [33, 33, 33])} rg`];
    let pen = left;
    for (const run of shape(String(text ?? ''), font, set)) {
      const used = this.useFace(run.face);
      const unit = (size * run.face.scale) / 1000; // font units to points
      parts.push(`/${used.name} ${num(size)} Tf`);
      // Glyphs go in groups drawn with TJ; a glyph moved off the baseline or sideways (a vowel sign or mark) is drawn alone.
      let group: string[] = [];
      let groupStart = pen;
      const flush = () => {
        if (group.length) parts.push(`1 0 0 1 ${num(groupStart)} ${num(base)} Tm [${group.join(' ')}] TJ`);
        group = [];
      };
      run.glyphs.forEach((glyph, i) => {
        const pos = run.positions[i];
        const gid = this.includeGlyph(used, glyph);
        const natural = used.widths.get(gid) ?? 0; // per 1000
        const advance = pos.xAdvance * run.face.scale; // per 1000
        if (pos.xOffset || pos.yOffset) {
          flush();
          parts.push(`1 0 0 1 ${num(pen + pos.xOffset * unit)} ${num(base + pos.yOffset * unit)} Tm <${hex4(gid)}> Tj`);
          pen += pos.xAdvance * unit;
          groupStart = pen;
          return;
        }
        if (!group.length) groupStart = pen;
        group.push(`<${hex4(gid)}>`);
        const adjust = Math.round((natural - advance) * 100) / 100;
        if (adjust) group.push(String(adjust));
        pen += pos.xAdvance * unit;
      });
      flush();
    }
    parts.push('ET');
    // Shaping reorders and joins letters (a Malayalam vowel sign is drawn before its consonant), so the text as typed
    // goes with it: copying or searching the PDF gives the words, not the glyph order.
    const plain = String(text ?? '').replace(/[\t\r\n]/g, ' ');
    const marked = /[^\x20-\x7e\xa0-\xff]/.test(plain) ? `/Span << /ActualText ${pdfString(plain)} >> BDC ${parts.join(' ')} EMC` : parts.join(' ');
    this.ops.push(marked);
  }

  private useFace(face: Face): UsedFace {
    let used = this.used.get(face.key);
    if (!used) {
      used = { face, name: `U${this.used.size + 1}`, subset: face.font.createSubset(), widths: new Map(), unicode: new Map() };
      this.used.set(face.key, used);
    }
    return used;
  }

  /** The glyph's number in this document's copy of the font. */
  private includeGlyph(used: UsedFace, glyph: fontkit.Glyph): number {
    const gid = used.subset.includeGlyph(glyph) as unknown as number;
    if (!used.widths.has(gid)) {
      used.widths.set(gid, Math.round(glyph.advanceWidth * used.face.scale));
      if (glyph.codePoints.length) used.unicode.set(gid, String.fromCodePoint(...glyph.codePoints));
    }
    return gid;
  }

  line(x1: number, y1: number, x2: number, y2: number, color: Rgb = [210, 210, 210], width = 0.6) {
    this.ops.push(`${rgb(color)} RG ${num(width)} w ${num(x1)} ${num(this.height - y1)} m ${num(x2)} ${num(this.height - y2)} l S`);
  }

  rect(x: number, y: number, w: number, h: number, fill: Rgb) {
    this.ops.push(`${rgb(fill)} rg ${num(x)} ${num(this.height - y - h)} ${num(w)} ${num(h)} re f`);
  }

  /** Draws a picture inside the box, keeping its proportions; returns the size it was drawn at. */
  image(img: PdfImage & { mask?: PdfImage }, x: number, y: number, maxW: number, maxH: number) {
    const scale = Math.min(maxW / img.width, maxH / img.height);
    const w = img.width * scale;
    const h = img.height * scale;
    this.images.push(img);
    this.ops.push(`q ${num(w)} 0 0 ${num(h)} ${num(x)} ${num(this.height - y - h)} cm /Im${this.images.length} Do Q`);
    return { w, h };
  }

  /**
   * The file. With a password (AUT-419) it is locked with the PDF standard security handler (revision 3, 128-bit
   * RC4), as utils/simplePdf does: every stream and string is encrypted with its object's key, and a reader asks for
   * the password before it shows anything.
   */
  toBuffer(meta: { title?: string; password?: string } = {}): Buffer {
    const objects: Buffer[] = [];
    const add = (body: string | Buffer) => {
      objects.push(typeof body === 'string' ? Buffer.from(body, 'latin1') : body);
      return objects.length;
    };
    const id = crypto.randomBytes(16);
    const sec = meta.password ? securityValues(meta.password, crypto.randomBytes(16).toString('hex'), id) : null;
    /** The bytes of the next object, encrypted with its key when the file is locked. */
    const seal = (data: Buffer) => (sec ? rc4(objectKey(sec.key, objects.length + 1), data) : data);
    const stream = (dict: string, data: Buffer) => {
      const body = seal(data);
      return Buffer.concat([Buffer.from(`<< ${dict} /Length ${body.length} >>\nstream\n`, 'latin1'), body, Buffer.from('\nendstream', 'latin1')]);
    };
    /** A text string in the next object: plain, or its encrypted bytes in hex when the file is locked. */
    const str = (bytes: Buffer, plain: string) => (sec ? `<${seal(bytes).toString('hex')}>` : plain);
    const latin = (t: string) => str(Buffer.from(t, 'latin1'), `(${t})`);

    const catalog = add('');
    const pagesObj = add('');
    const f1 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
    const f2 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
    // Each Noto font in use: its glyphs embedded as a TrueType subset, with widths and the text each glyph stands for.
    const unicodeFonts = [...this.used.values()].map((u, i) => {
      const f = u.face.font;
      const file = Buffer.from(u.subset.encode());
      const fileRef = add(stream(`/Length1 ${file.length} /Filter /FlateDecode`, zlib.deflateSync(file)));
      const tag = `${String.fromCharCode(65 + (i % 26))}AUTR${String.fromCharCode(65 + Math.floor(i / 26))}`;
      const psName = `${tag}+${(f.postscriptName || 'NotoSans').replace(/[^A-Za-z0-9-]/g, '')}`;
      const sc = u.face.scale;
      const bbox = f.bbox;
      const descriptor = add(
        `<< /Type /FontDescriptor /FontName /${psName} /Flags 4 /FontBBox [${[bbox.minX, bbox.minY, bbox.maxX, bbox.maxY].map((v) => Math.round(v * sc)).join(' ')}] /ItalicAngle 0 /Ascent ${Math.round(f.ascent * sc)} /Descent ${Math.round(f.descent * sc)} /CapHeight ${Math.round((f.capHeight || f.ascent) * sc)} /StemV 80 /FontFile2 ${fileRef} 0 R >>`
      );
      const gids = [...u.widths.keys()].sort((a, b) => a - b);
      const widths = gids.map((g) => `${g} [${u.widths.get(g)}]`).join(' ');
      const cid = add(
        `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /${psName} /CIDSystemInfo << /Registry ${latin('Adobe')} /Ordering ${latin('Identity')} /Supplement 0 >> /FontDescriptor ${descriptor} 0 R /DW 0 /W [${widths}] /CIDToGIDMap /Identity >>`
      );
      const entries = gids.filter((g) => u.unicode.has(g)).map((g) => `<${hex4(g)}> <${Buffer.from(u.unicode.get(g)!, 'utf16le').swap16().toString('hex').toUpperCase()}>`);
      const blocks: string[] = [];
      for (let k = 0; k < entries.length; k += 100) blocks.push(`${Math.min(100, entries.length - k)} beginbfchar\n${entries.slice(k, k + 100).join('\n')}\nendbfchar`);
      const cmap = Buffer.from(
        `/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n${blocks.join('\n')}\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend`,
        'latin1'
      );
      const toUnicode = add(stream('/Type /ToUnicode', cmap));
      const ref = add(`<< /Type /Font /Subtype /Type0 /BaseFont /${psName} /Encoding /Identity-H /DescendantFonts [${cid} 0 R] /ToUnicode ${toUnicode} 0 R >>`);
      return `/${u.name} ${ref} 0 R`;
    });
    const imageRefs = this.images.map((img) => {
      const mask = img.mask ? add(stream(img.mask.dict, img.mask.data)) : 0;
      return add(stream(`${img.dict}${mask ? ` /SMask ${mask} 0 R` : ''}`, img.data));
    });
    const xobjects = imageRefs.length ? ` /XObject << ${imageRefs.map((ref, i) => `/Im${i + 1} ${ref} 0 R`).join(' ')} >>` : '';
    const pageRefs = this.pages.map((ops) => {
      const content = zlib.deflateSync(Buffer.from(ops.join('\n'), 'latin1'));
      const contentRef = add(stream('/Filter /FlateDecode', content));
      return add(
        `<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${num(this.width)} ${num(this.height)}] /Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R${unicodeFonts.length ? ` ${unicodeFonts.join(' ')}` : ''} >>${xobjects} >> /Contents ${contentRef} 0 R >>`
      );
    });
    objects[catalog - 1] = Buffer.from(`<< /Type /Catalog /Pages ${pagesObj} 0 R >>`, 'latin1');
    objects[pagesObj - 1] = Buffer.from(`<< /Type /Pages /Kids [${pageRefs.map((r) => `${r} 0 R`).join(' ')}] /Count ${pageRefs.length} >>`, 'latin1');
    const title = meta.title ?? '';
    const titleBytes = /^[\x20-\x7e\xa0-\xff]*$/.test(title) ? Buffer.from(title, 'latin1') : Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(title, 'utf16le').swap16()]);
    const info = add(`<< /Producer ${latin('Autrium')} /Title ${sec ? str(titleBytes, '') : loadFaces() ? pdfString(title) : `(${esc(title)})`} >>`);
    // The encryption dictionary itself is not encrypted.
    const encrypt = sec ? add(`<< /Filter /Standard /V 2 /R 3 /Length 128 /P ${PDF_PERMISSIONS} /O <${sec.O.toString('hex')}> /U <${sec.U.toString('hex')}> >>`) : 0;

    const parts: Buffer[] = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
    const offsets: number[] = [];
    let pos = parts[0].length;
    objects.forEach((body, i) => {
      offsets.push(pos);
      const chunk = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, 'latin1'), body, Buffer.from('\nendobj\n', 'latin1')]);
      parts.push(chunk);
      pos += chunk.length;
    });
    const xref = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`, ...offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`)].join('');
    const hex = id.toString('hex');
    parts.push(Buffer.from(`${xref}trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R /Info ${info} 0 R${encrypt ? ` /Encrypt ${encrypt} 0 R` : ''} /ID [<${hex}> <${hex}>] >>\nstartxref\n${pos}\n%%EOF\n`, 'latin1'));
    return Buffer.concat(parts);
  }
}
