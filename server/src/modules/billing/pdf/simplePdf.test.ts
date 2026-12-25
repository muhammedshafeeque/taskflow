/** AUT-155: the small PDF writer behind server-made invoices. */
import zlib from 'zlib';
import { loadImage, SimplePdf, textWidth, toWinAnsi, wrapText } from './simplePdf';
import { pdfText } from './pdfText.testUtil';

describe('SimplePdf', () => {
  it('writes a PDF with its text, pages and a valid cross-reference table', () => {
    const pdf = new SimplePdf();
    pdf.text(40, 60, 'Invoice (draft) for Acme', { size: 14, font: 'bold' });
    pdf.addPage();
    pdf.text(40, 60, 'Second page');
    pdf.forEachPage((i) => pdf.text(550, 800, `Page ${i + 1}`, { align: 'right' }));
    const buf = pdf.toBuffer({ title: 'Test' });
    expect(buf.subarray(0, 8).toString()).toBe('%PDF-1.4');
    expect(buf.toString('latin1').trimEnd().endsWith('%%EOF')).toBe(true);
    expect(pdfText(buf)).toEqual(['Invoice (draft) for Acme\nPage 1', 'Second page\nPage 2']);
    // Each object's offset in the table points at that object.
    const s = buf.toString('latin1');
    const offsets = [...s.slice(s.indexOf('\nxref\n')).matchAll(/^(\d{10}) 00000 n $/gm)].map((x) => Number(x[1]));
    expect(offsets.length).toBeGreaterThan(5);
    offsets.forEach((o, i) => expect(s.slice(o, o + 12)).toMatch(new RegExp(`^${i + 1} 0 obj`)));
  });

  it('keeps Latin-1, swaps typographic marks and replaces the rest', () => {
    expect(toWinAnsi('Café – “ok” ₹')).toBe('Café - "ok" ?');
  });

  it('measures with the Helvetica widths and wraps to a width', () => {
    expect(textWidth('Hello', 10)).toBeCloseTo(22.78, 1);
    expect(textWidth('Hello', 10, 'bold')).toBeGreaterThan(textWidth('Hello', 10));
    const lines = wrapText('one two three four five six seven eight nine ten', 60, 10);
    expect(lines.length).toBeGreaterThan(1);
    for (const l of lines) expect(textWidth(l, 10)).toBeLessThanOrEqual(60);
    expect(wrapText('a\nb', 100, 10)).toEqual(['a', 'b']);
  });

  it('reads JPEG and PNG pictures, and leaves anything else out', () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x10, 0x00, 0x20, 0x03, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(loadImage(jpeg)).toMatchObject({ width: 32, height: 16 });
    const png = (type: number, channels: number) => {
      const raw = Buffer.alloc(2 * (1 + 2 * channels), 7);
      raw[0] = 0;
      raw[1 + 2 * channels] = 1;
      const chunk = (name: string, data: Buffer) => {
        const len = Buffer.alloc(4);
        len.writeUInt32BE(data.length);
        return Buffer.concat([len, Buffer.from(name), data, Buffer.alloc(4)]);
      };
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(2, 0);
      ihdr.writeUInt32BE(2, 4);
      ihdr[8] = 8;
      ihdr[9] = type;
      return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
    };
    expect(loadImage(png(2, 3))).toMatchObject({ width: 2, height: 2 });
    expect(loadImage(png(6, 4))?.mask).toBeTruthy();
    expect(loadImage(Buffer.from('GIF89a....'))).toBeNull();
    const pdf = new SimplePdf();
    pdf.image(loadImage(png(6, 4))!, 40, 40, 100, 100);
    expect(pdf.toBuffer().toString('latin1')).toContain('/SMask');
  });
});
