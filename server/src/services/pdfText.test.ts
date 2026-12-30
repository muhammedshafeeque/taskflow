/**
 * AUT-304: providers other than Claude get a PDF's text in the prompt instead of the file; a PDF with no text
 * (a scan) is refused with what to do. Photos are still sent as files.
 */
// pdfjs's worker can't load inside jest, so the parser reads the text drawn in the test PDF (checked against the
// real pdf-parse by hand: it gives the same text).
jest.mock('pdf-parse', () => ({
  PDFParse: class {
    constructor(private readonly load: { data: Uint8Array }) {}
    async getText(params: { first?: number; pageJoiner?: string }) {
      expect(params).toMatchObject({ first: 200, pageJoiner: '' });
      const raw = Buffer.from(this.load.data).toString('latin1');
      if (!raw.startsWith('%PDF-')) throw new Error('Invalid PDF structure.');
      return { text: [...raw.matchAll(/\((.*)\) Tj/g)].map((m) => m[1]).join('\n') + '  \n\n\n\n' };
    }
    async destroy() {}
  },
}));

import { pdfText } from './pdfText';
import { pdfFilesAsText } from './ai.service';

/** A one-page PDF with the given text (or no text at all), with a correct cross-reference table. */
function pdf(text: string | null): Buffer {
  const content = text === null ? '' : `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

describe('PDF text for providers that cannot read files', () => {
  it('reads the text of a PDF', async () => {
    expect(await pdfText(pdf('Invoices are payable within 60 days.'))).toBe('Invoices are payable within 60 days.');
  });

  it('puts PDF text in the prompt and keeps photos as files', async () => {
    const photo = { mediaType: 'image/png', data: Buffer.from('png') };
    const out = await pdfFilesAsText([{ mediaType: 'application/pdf', data: pdf('Governed by the laws of India.') }, photo]);
    expect(out.files).toEqual([photo]);
    expect(out.text).toContain('<pdf_file n="1">');
    expect(out.text).toContain('Governed by the laws of India.');
    expect(await pdfFilesAsText(undefined)).toEqual({ files: [], text: '' });
  });

  it('refuses a PDF with no text, saying it may be a scan', async () => {
    await expect(pdfFilesAsText([{ mediaType: 'application/pdf', data: pdf(null) }])).rejects.toThrow(/may be a scan/);
    await expect(pdfFilesAsText([{ mediaType: 'application/pdf', data: Buffer.from('not a pdf') }])).rejects.toThrow(/may be a scan/);
  });
});
