import { PDFDocument, StandardFonts } from 'pdf-lib';
import { appendCertificate } from './signedCopy';
import { pdfText } from '../../billing/pdf/pdfText.testUtil';
import { renderSigningCertificate } from './signingCertificate';

async function agreement(pages: number): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pages; i++) doc.addPage().drawText(`Agreement page ${i + 1}`, { x: 50, y: 700, font, size: 12 });
  return Buffer.from(await doc.save());
}

const certificate = renderSigningCertificate({
  title: 'MSA',
  company: 'Northwind',
  customer: 'Acme',
  document: { originalName: 'msa.pdf', version: 2, sha256: 'a'.repeat(64) },
  signatures: [{ side: 'customer', name: 'Omar', email: 'omar@acme.test', typedName: 'Omar Haddad', signedAt: new Date('2027-01-02T10:00:00Z'), ip: '10.0.0.1' }],
  events: [{ at: new Date('2027-01-01T10:00:00Z'), action: 'Sent for signature', by: 'Sam' }],
  generatedAt: new Date('2027-01-02T10:00:00Z'),
});

describe('appendCertificate (AUT-294)', () => {
  it('puts the agreement pages first and the signature pages after them', async () => {
    const certPages = (await PDFDocument.load(certificate)).getPageCount();
    const out = await appendCertificate(await agreement(3), certificate);
    expect(out).not.toBeNull();
    const merged = await PDFDocument.load(out!);
    expect(merged.getPageCount()).toBe(3 + certPages);
  });

  it('gives up on a file that is not a readable PDF', async () => {
    expect(await appendCertificate(Buffer.from('%PDF-1.4 not really a pdf'), certificate)).toBeNull();
  });

  it('writes a Malayalam signer name with the embedded fonts (AUT-399)', async () => {
    const pdf = renderSigningCertificate({
      title: 'സേവന കരാർ',
      company: 'Northwind',
      customer: 'അക്മി',
      document: { originalName: 'msa.pdf', version: 1, sha256: 'b'.repeat(64) },
      signatures: [{ side: 'customer', name: 'മുഹമ്മദ്', email: 'm@acme.test', typedName: 'മുഹമ്മദ് ഷഫീഖ്', signedAt: new Date('2027-01-02T10:00:00Z') }],
      events: [{ at: new Date('2027-01-01T10:00:00Z'), action: 'Signed', by: 'മുഹമ്മദ്' }],
      generatedAt: new Date('2027-01-02T10:00:00Z'),
    });
    expect(pdf.toString('latin1')).toContain('NotoSansMalayalam');
    const text = pdfText(pdf).join('\n');
    for (const t of ['സേവന കരാർ', 'Customer: അക്മി', 'മുഹമ്മദ് ഷഫീഖ് (for the customer)', 'by മുഹമ്മദ്']) expect(text).toContain(t);
    expect(text).not.toContain('?');
    expect((await PDFDocument.load(pdf)).getPageCount()).toBe(1);
  });
});
