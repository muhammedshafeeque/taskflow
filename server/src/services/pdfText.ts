/**
 * Text of a PDF, read on the server (AUT-304): for AI providers that can't read files, and for checking what a
 * model quoted. A scanned PDF has no text layer and gives ''.
 */
const MAX_PAGES = 200;

export async function pdfText(buffer: Buffer, maxPages = MAX_PAGES): Promise<string> {
  const { PDFParse } = await import('pdf-parse');
  const parser = new PDFParse({ data: new Uint8Array(buffer), isEvalSupported: false, verbosity: 0 });
  try {
    const result = await parser.getText({ first: maxPages, pageJoiner: '' });
    return String(result.text ?? '')
      .replace(/\r/g, '')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  } finally {
    await parser.destroy().catch(() => undefined);
  }
}
