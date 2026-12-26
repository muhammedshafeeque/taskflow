/**
 * A small PDF writer for HR letters (AUT-185): A4 pages with the company letterhead, the letter's paragraphs (bold
 * runs allowed), the signature block (typed signature, and a JPEG stamp when one is set) and a footer with the
 * verification code, its address and a QR code. Uses the standard Helvetica and Times fonts, so text is limited to
 * Western European characters; anything else is replaced.
 */
import QRCode from 'qrcode';
import type { Run } from './letters';

const W = 595.28;
const H = 841.89;
const M = 56;

/* Advance widths (per 1000 em) for ASCII 32–126 from the standard font metrics. */
const HELV = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
const HELV_B = [278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584];

const WINANSI: Record<string, number> = { '€': 0x80, '‚': 0x82, '„': 0x84, '…': 0x85, '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94, '•': 0x95, '–': 0x96, '—': 0x97, '™': 0x99 };
const REPLACE: Record<string, string> = { '₹': 'Rs.', '\t': ' ', '\u00a0': ' ' };

/** The text as WinAnsi bytes (one per character), with the characters the fonts lack replaced. */
export function toWinAnsi(s: string): string {
  let out = '';
  for (const ch of s) {
    if (REPLACE[ch] !== undefined) out += REPLACE[ch];
    else if (WINANSI[ch]) out += String.fromCharCode(WINANSI[ch]);
    else {
      const c = ch.codePointAt(0)!;
      out += (c >= 32 && c <= 126) || (c >= 0xa1 && c <= 0xff) ? ch : '?';
    }
  }
  return out;
}

export function textWidth(s: string, size: number, bold = false): number {
  const table = bold ? HELV_B : HELV;
  let w = 0;
  for (const ch of s) {
    const c = ch.charCodeAt(0);
    w += c >= 32 && c <= 126 ? table[c - 32] : 556;
  }
  return (w * size) / 1000;
}

const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');

type Line = Run[];
/** Splits runs into lines that fit `width`, keeping bold with each word. */
export function wrapRuns(runs: Run[], width: number, size: number): Line[] {
  const words: Array<{ text: string; bold: boolean; space: boolean }> = [];
  for (const r of runs) {
    const parts = toWinAnsi(r.text).split(/(\s+)/);
    for (const p of parts) {
      if (!p) continue;
      if (/^\s+$/.test(p)) words.push({ text: ' ', bold: r.bold, space: true });
      else words.push({ text: p, bold: r.bold, space: false });
    }
  }
  const lines: Line[] = [];
  let line: Run[] = [];
  let w = 0;
  const push = () => {
    while (line.length && line[line.length - 1].text === ' ') line.pop();
    lines.push(line);
    line = [];
    w = 0;
  };
  for (const word of words) {
    const ww = textWidth(word.text, size, word.bold);
    if (word.space) {
      if (line.length) (line.push({ text: ' ', bold: word.bold }), (w += ww));
      continue;
    }
    if (w + ww > width && line.length) push();
    line.push({ text: word.text, bold: word.bold });
    w += ww;
  }
  if (line.length) push();
  return lines;
}

export type LetterPdfInput = {
  company: { name: string; address?: string; website?: string };
  title: string;
  number: string;
  date: string;
  paragraphs: Run[][][];
  signatory: { name: string; title: string; typed: boolean };
  stampJpeg?: Buffer | null;
  verify: { code: string; url: string };
};

function jpegSize(buf: Buffer): { width: number; height: number } | null {
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i < buf.length) {
    if (buf[i] !== 0xff) return null;
    const marker = buf[i + 1];
    const len = buf.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    i += 2 + len;
  }
  return null;
}

/** True for a JPEG this writer can place (baseline or progressive, with a size). */
export const isUsableJpeg = (buf: Buffer) => jpegSize(buf) !== null;

/** The letter as a PDF file. */
export async function letterPdf(input: LetterPdfInput): Promise<Buffer> {
  const pages: string[] = [];
  let ops: string[] = [];
  let y = H - M;
  const text = (x: number, yy: number, s: string, size: number, font: 'F1' | 'F2' | 'F3' = 'F1', gray = 0) => ops.push(`${gray} g BT /${font} ${size} Tf ${x.toFixed(2)} ${yy.toFixed(2)} Td (${esc(toWinAnsi(s))}) Tj ET`);
  const rule = (yy: number) => ops.push(`0.8 G 0.5 w ${M} ${yy.toFixed(2)} m ${(W - M).toFixed(2)} ${yy.toFixed(2)} l S`);
  const header = () => {
    text(M, y - 18, input.company.name, 16, 'F2');
    const sub = [input.company.address, input.company.website].filter(Boolean).join('  ·  ');
    if (sub) text(M, y - 34, sub, 9, 'F1', 0.35);
    y -= 46;
    rule(y);
    y -= 28;
  };
  const footerReserve = 92;
  const newPage = () => {
    pages.push(ops.join('\n'));
    ops = [];
    y = H - M;
    header();
  };
  header();
  text(M, y, input.date, 10, 'F1', 0.25);
  const ref = `Ref: ${input.number}`;
  text(W - M - textWidth(ref, 10), y, ref, 10, 'F1', 0.25);
  y -= 30;
  text(M, y, input.title, 13, 'F2');
  y -= 26;

  const size = 11;
  const lead = 16;
  for (const para of input.paragraphs) {
    for (const runs of para) {
      for (const line of wrapRuns(runs, W - 2 * M, size)) {
        if (y - lead < M + footerReserve) newPage();
        const parts = line.map((r) => `/${r.bold ? 'F2' : 'F1'} ${size} Tf (${esc(r.text)}) Tj`);
        ops.push(`0 g BT ${M} ${y.toFixed(2)} Td ${parts.join(' ')} ET`);
        y -= lead;
      }
    }
    y -= 8;
  }

  // Signature block.
  const stamp = input.stampJpeg && jpegSize(input.stampJpeg);
  const blockHeight = 70 + (stamp ? 70 : 0);
  if (y - blockHeight < M + footerReserve) newPage();
  y -= 10;
  text(M, y, 'For ' + input.company.name, 11);
  y -= 30;
  if (stamp) {
    const h = 64;
    const w = Math.min(160, (stamp.width / stamp.height) * h);
    ops.push(`q ${w.toFixed(2)} 0 0 ${h} ${M} ${(y - h + 14).toFixed(2)} cm /Im1 Do Q`);
    y -= h;
  }
  if (input.signatory.typed && input.signatory.name) {
    text(M, y, input.signatory.name, 18, 'F3', 0.1);
    y -= 20;
  }
  text(M, y, input.signatory.name || 'Authorised signatory', 11, 'F2');
  y -= 15;
  if (input.signatory.title) text(M, y, input.signatory.title, 10, 'F1', 0.3);

  // Footer with the verification code and a QR code, on the last page.
  const qr = QRCode.create(input.verify.url, { errorCorrectionLevel: 'M' });
  const n = qr.modules.size;
  const box = 64;
  const cell = box / n;
  const qx = W - M - box;
  const qy = M;
  const cells: string[] = [];
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.modules.get(r, c)) cells.push(`${(qx + c * cell).toFixed(2)} ${(qy + (n - 1 - r) * cell).toFixed(2)} ${cell.toFixed(2)} ${cell.toFixed(2)} re`);
  ops.push(`0 g ${cells.join(' ')} f`);
  rule(qy + box + 10);
  text(M, qy + 44, `Verification code: ${input.verify.code}`, 9, 'F2', 0.2);
  text(M, qy + 30, 'Check this letter at', 8, 'F1', 0.35);
  text(M, qy + 18, input.verify.url, 8, 'F1', 0.35);
  pages.push(ops.join('\n'));

  // Objects: 1 catalog, 2 pages, 3–5 fonts, 6 image (optional), then a content and a page object per page.
  const objects: Buffer[] = [];
  const add = (body: string | Buffer) => objects.push(typeof body === 'string' ? Buffer.from(body, 'latin1') : body);
  const firstPage = stamp ? 7 : 6;
  const kids = pages.map((_, i) => `${firstPage + i * 2 + 1} 0 R`).join(' ');
  add('<< /Type /Catalog /Pages 2 0 R >>');
  add(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Times-Italic /Encoding /WinAnsiEncoding >>');
  if (stamp) add(Buffer.concat([Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${stamp.width} /Height ${stamp.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${input.stampJpeg!.length} >>\nstream\n`, 'latin1'), input.stampJpeg!, Buffer.from('\nendstream', 'latin1')]));
  const resources = `<< /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >>${stamp ? ' /XObject << /Im1 6 0 R >>' : ''} >>`;
  for (let i = 0; i < pages.length; i++) {
    const content = Buffer.from(pages[i], 'latin1');
    add(Buffer.concat([Buffer.from(`<< /Length ${content.length} >>\nstream\n`, 'latin1'), content, Buffer.from('\nendstream', 'latin1')]));
    add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources ${resources} /Contents ${firstPage + i * 2} 0 R >>`);
  }
  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  const offsets: number[] = [];
  let pos = chunks[0].length;
  objects.forEach((o, i) => {
    offsets.push(pos);
    const b = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, 'latin1'), o, Buffer.from('\nendobj\n', 'latin1')]);
    chunks.push(b);
    pos += b.length;
  });
  const xref = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`, ...offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`)].join('');
  chunks.push(Buffer.from(`${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${pos}\n%%EOF\n`, 'latin1'));
  return Buffer.concat(chunks);
}
