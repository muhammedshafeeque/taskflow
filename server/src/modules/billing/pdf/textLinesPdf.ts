/**
 * Lines of text laid out on A4 pages with the shared Unicode writer (AUT-419): the same simple layout as
 * utils/simplePdf's textPages, but drawn with the Noto fonts, so Malayalam, Hindi, Tamil or Arabic names and the rupee
 * sign show as written. With a password the file is locked, as emailed payslips are.
 */
import { SimplePdf } from './simplePdf';

export interface TextLine {
  /** Indent from the left margin, in points. */
  x?: number;
  size?: number;
  bold?: boolean;
  text: string;
  /** Drawn against the right margin on the same line, such as an amount. */
  right?: string;
  /** Extra space above the line, in points. */
  gap?: number;
}

export function textLinesPdf(lines: TextLine[], opts: { password?: string; title?: string; margin?: number } = {}): Buffer {
  const margin = opts.margin ?? 56;
  const pdf = new SimplePdf();
  let y = margin;
  for (const l of lines) {
    const size = l.size ?? 10;
    const lead = size + 5 + (l.gap ?? 0);
    if (y + lead > pdf.height - margin) {
      pdf.addPage();
      y = margin;
    }
    y += lead;
    const font = l.bold ? 'bold' : 'regular';
    pdf.text(margin + (l.x ?? 0), y, l.text, { size, font, color: [0, 0, 0] });
    if (l.right !== undefined) pdf.text(pdf.width - margin, y, l.right, { size, font, color: [0, 0, 0], align: 'right' });
  }
  return pdf.toBuffer({ title: opts.title, password: opts.password });
}
