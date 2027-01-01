/**
 * A small PDF writer for HR letters (AUT-185): A4 pages with the company letterhead, the letter's paragraphs (bold
 * runs allowed), the signature block (typed signature, and a JPEG stamp when one is set) and a footer with the
 * verification code, its address and a QR code. Text is drawn with the shared Noto fonts (AUT-399, as invoices do
 * since AUT-310), so Malayalam, Hindi, Tamil and Arabic names and the rupee sign show as written.
 */
import QRCode from 'qrcode';
import { loadImage, SimplePdf, textWidth as pdfTextWidth, type Rgb } from '../billing/pdf/simplePdf';
import type { Run } from './letters';

const M = 56;

const WINANSI: Record<string, number> = { '€': 0x80, '‚': 0x82, '„': 0x84, '…': 0x85, '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94, '•': 0x95, '–': 0x96, '—': 0x97, '™': 0x99 };
const REPLACE: Record<string, string> = { '₹': 'Rs.', '\t': ' ', '\u00a0': ' ' };

/** The text as WinAnsi bytes (one per character), with the characters Helvetica lacks replaced. Still used by the emailed payslip, which is drawn with Helvetica. */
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

/** The text's width in points, with the same fonts the letter is drawn with (the Noto fonts, or Helvetica without them). */
export function textWidth(s: string, size: number, bold = false): number {
  return pdfTextWidth(s, size, bold ? 'bold' : 'regular');
}

type Line = Run[];
/** Splits runs into lines that fit `width`, keeping bold with each word. */
export function wrapRuns(runs: Run[], width: number, size: number): Line[] {
  const words: Array<{ text: string; bold: boolean; space: boolean }> = [];
  for (const r of runs) {
    const parts = r.text.replace(/\u00a0/g, ' ').split(/(\s+)/);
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
  const pdf = new SimplePdf();
  const W = pdf.width;
  const H = pdf.height;
  const gray = (g: number): Rgb => [Math.round(g * 255), Math.round(g * 255), Math.round(g * 255)];
  // y counts down from the top of the page, as SimplePdf does; `y` is the baseline of the next line.
  let y = M;
  const text = (x: number, yy: number, s: string, size: number, bold = false, g = 0) => pdf.text(x, yy, s, { size, font: bold ? 'bold' : 'regular', color: gray(g) });
  const rule = (yy: number) => pdf.line(M, yy, W - M, yy, gray(0.8), 0.5);
  const header = () => {
    text(M, y + 18, input.company.name, 16, true);
    const sub = [input.company.address, input.company.website].filter(Boolean).join('  ·  ');
    if (sub) text(M, y + 34, sub, 9, false, 0.35);
    y += 46;
    rule(y);
    y += 28;
  };
  const footerReserve = 92;
  const newPage = () => {
    pdf.addPage();
    y = M;
    header();
  };
  header();
  text(M, y, input.date, 10, false, 0.25);
  pdf.text(W - M, y, `Ref: ${input.number}`, { size: 10, color: gray(0.25), align: 'right' });
  y += 30;
  text(M, y, input.title, 13, true);
  y += 26;

  const size = 11;
  const lead = 16;
  for (const para of input.paragraphs) {
    for (const runs of para) {
      for (const line of wrapRuns(runs, W - 2 * M, size)) {
        if (y + lead > H - M - footerReserve) newPage();
        // Words of the same weight are drawn together, so the line reads back (and copies) as one piece of text.
        const groups: Run[] = [];
        for (const r of line) {
          const last = groups[groups.length - 1];
          if (last && (last.bold === r.bold || !r.text.trim())) last.text += r.text;
          else groups.push({ ...r });
        }
        let x = M;
        for (const g of groups) {
          pdf.text(x, y, g.text, { size, font: g.bold ? 'bold' : 'regular', color: [0, 0, 0] });
          x += textWidth(g.text, size, g.bold);
        }
        y += lead;
      }
    }
    y += 8;
  }

  // Signature block.
  const stamp = input.stampJpeg && jpegSize(input.stampJpeg) ? loadImage(input.stampJpeg) : null;
  const blockHeight = 70 + (stamp ? 70 : 0);
  if (y + blockHeight > H - M - footerReserve) newPage();
  y += 10;
  text(M, y, 'For ' + input.company.name, 11);
  y += 30;
  if (stamp) {
    const h = 64;
    pdf.image(stamp, M, y - 14, 160, h);
    y += h;
  }
  if (input.signatory.typed && input.signatory.name) {
    text(M, y, input.signatory.name, 18, false, 0.1);
    y += 20;
  }
  text(M, y, input.signatory.name || 'Authorised signatory', 11, true);
  y += 15;
  if (input.signatory.title) text(M, y, input.signatory.title, 10, false, 0.3);

  // Footer with the verification code and a QR code, on the last page.
  const qr = QRCode.create(input.verify.url, { errorCorrectionLevel: 'M' });
  const n = qr.modules.size;
  const box = 64;
  const cell = box / n;
  const qx = W - M - box;
  const top = H - M - box; // top edge of the QR code
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.modules.get(r, c)) pdf.rect(qx + c * cell, top + r * cell, cell, cell, [0, 0, 0]);
  rule(top - 10);
  text(M, H - M - 44, `Verification code: ${input.verify.code}`, 9, true, 0.2);
  text(M, H - M - 30, 'Check this letter at', 8, false, 0.35);
  text(M, H - M - 18, input.verify.url, 8, false, 0.35);
  return pdf.toBuffer({ title: input.title });
}
