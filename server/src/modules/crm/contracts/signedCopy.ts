/**
 * The signed copy of a contract (AUT-294): one PDF with the agreement's own pages followed by the signature
 * page and audit trail, so "the signed contract" is a single file that can't be forwarded without its
 * signatures.
 */
import { PDFDocument } from 'pdf-lib';

/**
 * Appends the certificate's pages to the agreement. Returns null when the agreement can't be read as a PDF
 * (damaged or password protected); the certificate is then kept on its own as before.
 */
export async function appendCertificate(agreement: Buffer, certificate: Buffer): Promise<Buffer | null> {
  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(agreement, { updateMetadata: false });
    if (doc.isEncrypted || doc.getPageCount() === 0) return null;
  } catch {
    return null;
  }
  const cert = await PDFDocument.load(certificate);
  const pages = await doc.copyPages(cert, cert.getPageIndices());
  for (const p of pages) doc.addPage(p);
  return Buffer.from(await doc.save());
}

export async function readAll(stream: AsyncIterable<unknown>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}
