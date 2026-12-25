/**
 * A small PDF writer for documents the server makes (AUT-155): A4 pages, the built-in Helvetica fonts, text, lines,
 * filled boxes and JPEG or plain PNG pictures. It needs no package, so invoices can be made anywhere the server runs.
 *
 * Text uses WinAnsi (Latin-1) encoding: characters outside it are written as "?". Amounts are therefore shown with
 * the currency code (INR 1,200.00) rather than a symbol that the built-in fonts may not have.
 */
import zlib from 'zlib';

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

/** Latin-1 only; anything else becomes "?". Tabs and line breaks become spaces. */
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

export function textWidth(text: string, size: number, font: Font = 'regular'): number {
  const table = font === 'bold' ? W_BOLD : W_REG;
  let w = 0;
  for (const ch of toWinAnsi(text)) {
    const c = ch.charCodeAt(0);
    w += c >= 32 && c <= 126 ? table[c - 32] : 556;
  }
  return (w * size) / 1000;
}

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
      let rest = word;
      while (textWidth(rest, size, font) > width && rest.length > 1) {
        let cut = rest.length - 1;
        while (cut > 1 && textWidth(rest.slice(0, cut), size, font) > width) cut--;
        out.push(rest.slice(0, cut));
        rest = rest.slice(cut);
      }
      line = rest;
    }
    out.push(line);
  }
  return out;
}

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
  if (!width || !height || depth !== 8 || interlace !== 0 || ![0, 2, 4, 6].includes(type)) return null;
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

/** A JPEG or 8-bit PNG ready to draw, or null for anything else (the document is made without it). */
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
    this.ops.push(`BT /${font === 'bold' ? 'F2' : 'F1'} ${num(size)} Tf ${rgb(opts.color ?? [33, 33, 33])} rg ${num(left)} ${num(this.height - y)} Td (${esc(text)}) Tj ET`);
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

  toBuffer(meta: { title?: string } = {}): Buffer {
    const objects: Buffer[] = [];
    const add = (body: string | Buffer) => {
      objects.push(typeof body === 'string' ? Buffer.from(body, 'latin1') : body);
      return objects.length;
    };
    const stream = (dict: string, data: Buffer) => Buffer.concat([Buffer.from(`<< ${dict} /Length ${data.length} >>\nstream\n`, 'latin1'), data, Buffer.from('\nendstream', 'latin1')]);

    const catalog = add('');
    const pagesObj = add('');
    const f1 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
    const f2 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
    const imageRefs = this.images.map((img) => {
      const mask = img.mask ? add(stream(img.mask.dict, img.mask.data)) : 0;
      return add(stream(`${img.dict}${mask ? ` /SMask ${mask} 0 R` : ''}`, img.data));
    });
    const xobjects = imageRefs.length ? ` /XObject << ${imageRefs.map((ref, i) => `/Im${i + 1} ${ref} 0 R`).join(' ')} >>` : '';
    const pageRefs = this.pages.map((ops) => {
      const content = zlib.deflateSync(Buffer.from(ops.join('\n'), 'latin1'));
      const contentRef = add(stream('/Filter /FlateDecode', content));
      return add(
        `<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${num(this.width)} ${num(this.height)}] /Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >>${xobjects} >> /Contents ${contentRef} 0 R >>`
      );
    });
    objects[catalog - 1] = Buffer.from(`<< /Type /Catalog /Pages ${pagesObj} 0 R >>`, 'latin1');
    objects[pagesObj - 1] = Buffer.from(`<< /Type /Pages /Kids [${pageRefs.map((r) => `${r} 0 R`).join(' ')}] /Count ${pageRefs.length} >>`, 'latin1');
    const info = add(`<< /Producer (Autrium) /Title (${esc(meta.title ?? '')}) >>`);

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
    parts.push(Buffer.from(`${xref}trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R /Info ${info} 0 R >>\nstartxref\n${pos}\n%%EOF\n`, 'latin1'));
    return Buffer.concat(parts);
  }
}
