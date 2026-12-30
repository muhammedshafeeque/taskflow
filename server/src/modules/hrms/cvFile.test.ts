import JSZip from 'jszip';
import { CV_TEXT_MAX, cvKind, extractCvText, tidyCvText, wordXmlToText } from './cvFile';

const mockPdfCalls: Array<{ load: Record<string, unknown>; params: Record<string, unknown> }> = [];
jest.mock('pdf-parse', () => ({
  PDFParse: class {
    constructor(private readonly load: Record<string, unknown>) {}
    async getText(params: Record<string, unknown>) {
      mockPdfCalls.push({ load: this.load, params });
      if (Buffer.from(this.load.data as Uint8Array).includes('broken')) throw new Error('Invalid PDF structure.');
      return { text: 'Anna Example\nFrontend engineer   \n\n\n\nSkills: React, TypeScript' };
    }
    async destroy() {}
  },
}));

async function docx(body: string, header?: string): Promise<Buffer> {
  const zip = new JSZip();
  zip.file('word/document.xml', `<?xml version="1.0"?><w:document><w:body>${body}</w:body></w:document>`);
  if (header) zip.file('word/header1.xml', `<w:hdr>${header}</w:hdr>`);
  return zip.generateAsync({ type: 'nodebuffer' });
}
const p = (...runs: string[]) => `<w:p>${runs.map((r) => `<w:r>${r}</w:r>`).join('')}</w:p>`;
const PDF = Buffer.from('%PDF-1.4\n1 0 obj << >> endobj\n%%EOF');
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]);

describe('CV files (AUT-287)', () => {
  it('accepts a real PDF or .docx and refuses anything else with a clear reason', async () => {
    expect(cvKind({ buffer: PDF, originalName: 'Anna CV.pdf', mimeType: 'application/octet-stream' })).toBe('pdf');
    expect(cvKind({ buffer: await docx(p('<w:t>x</w:t>')), originalName: 'cv.DOCX', mimeType: '' })).toBe('docx');
    expect(() => cvKind({ buffer: ZIP, originalName: 'cv.doc', mimeType: 'application/msword' })).toThrow(/\.doc\) files can’t be read/);
    expect(() => cvKind({ buffer: Buffer.from('just text'), originalName: 'cv.pdf', mimeType: 'application/pdf' })).toThrow(/doesn’t look like a real PDF/);
    expect(() => cvKind({ buffer: PDF, originalName: 'cv.png', mimeType: 'image/png' })).toThrow(/PDF or Word/);
    expect(() => cvKind({ buffer: Buffer.from('<html>'), originalName: 'cv.html', mimeType: 'text/html' })).toThrow(/PDF or Word/);
  });

  it('reads a Word CV: paragraphs, breaks, entities and the header, without deleted text', async () => {
    const file = await docx(
      p('<w:t>Anna &amp; Co</w:t>') + p('<w:t>React</w:t><w:tab/><w:t>TypeScript</w:t>', '<w:br/><w:t>GraphQL &#8211; Node</w:t>') + '<w:del><w:r><w:delText>removed</w:delText></w:r></w:del>',
      p('<w:t>anna@example.com</w:t>')
    );
    expect(await extractCvText(file, 'docx')).toBe('Anna & Co\nReact TypeScript\nGraphQL – Node\n\nanna@example.com');
    expect(wordXmlToText('<w:p><w:r><w:t xml:space="preserve">A &lt;b&gt; </w:t></w:r></w:p>')).toBe('A <b> \n');
  });

  it('reads a PDF CV from its first pages only, with eval off, and tidies the text', async () => {
    expect(await extractCvText(PDF, 'pdf')).toBe('Anna Example\nFrontend engineer\n\nSkills: React, TypeScript');
    expect(mockPdfCalls.at(-1)).toMatchObject({ load: { isEvalSupported: false }, params: { first: 20, pageJoiner: '' } });
  });

  it('gives no text, rather than failing, for a file it cannot read', async () => {
    expect(await extractCvText(Buffer.from('%PDF-1.4 broken'), 'pdf')).toBe('');
    expect(await extractCvText(Buffer.from('PK\u0003\u0004 not really a zip'), 'docx')).toBe('');
    expect(await extractCvText(await new JSZip().file('other.xml', '<x/>').generateAsync({ type: 'nodebuffer' }), 'docx')).toBe('');
  });

  it('caps the text and drops control characters', () => {
    expect(tidyCvText('a\u0000b\r\nc')).toBe('ab\nc');
    expect(tidyCvText('x'.repeat(CV_TEXT_MAX + 50))).toHaveLength(CV_TEXT_MAX);
  });
});

