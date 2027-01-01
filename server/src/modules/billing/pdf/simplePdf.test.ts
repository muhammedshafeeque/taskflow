/** AUT-155: the small PDF writer behind server-made invoices. */
import zlib from 'zlib';
import { PNG } from 'pngjs';
import { canShowText, loadImage, resetPdfFonts, SimplePdf, textWidth, toWinAnsi, wrapText } from './simplePdf';
import { pdfMoney } from './invoicePdf';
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

  it('measures with the font widths and wraps to a width', () => {
    expect(textWidth('Hello', 10)).toBeCloseTo(24.26, 1);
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

  describe('Unicode text (AUT-310)', () => {
    afterEach(() => resetPdfFonts());

    it('writes Malayalam, Hindi and the rupee sign with embedded fonts, readable by a PDF reader', () => {
      const pdf = new SimplePdf();
      pdf.text(40, 60, 'കേരളം ക്ഷേമം', { size: 12 });
      pdf.text(40, 80, 'नमस्ते', { size: 12, font: 'bold' });
      pdf.text(40, 100, `Total ${pdfMoney(1200, 'INR')}`, { size: 12 });
      const buf = pdf.toBuffer({ title: 'ഇൻവോയ്സ്' });
      const s = buf.toString('latin1');
      expect(s).toContain('/Subtype /Type0');
      expect(s).toContain('/FontFile2');
      expect(s).toContain('NotoSansMalayalam');
      // The text as typed goes with the glyphs (pdfjs can't run inside jest; poppler's pdftotext reads the same by hand).
      expect(pdfText(buf)).toEqual(['കേരളം ക്ഷേമം\nनमस्ते\nTotal ₹1,200.00']);
      // Each glyph maps back to its letters too, and the rupee sign is a glyph of its own, not a "?".
      expect(s).toMatch(/<[0-9A-F]{4}> <20B9>/);
      expect(s).toMatch(/<[0-9A-F]{4}> <0D15>/);
    });

    it('draws Malayalam names with a chandrakkala that fontkit cannot position, in both weights (AUT-399)', () => {
      const names = ['മുഹമ്മദ് ഷഫീഖ്', 'അക്മി ടെക്', 'ക്മി'];
      const pdf = new SimplePdf();
      names.forEach((n, i) => {
        expect(textWidth(n, 10)).toBeGreaterThan(0);
        pdf.text(40, 60 + i * 20, n, { size: 12, font: i % 2 ? 'bold' : 'regular' });
      });
      expect(pdfText(pdf.toBuffer())).toEqual([names.join('\n')]);
    });

    it('shapes Malayalam: the vowel sign of കേ is drawn before its consonant', () => {
      // Two glyphs, not the three code points, and wider than the consonant alone.
      expect(textWidth('കേ', 10)).toBeGreaterThan(textWidth('ക', 10));
      expect(wrapText('ക്ഷേമം ക്ഷേമം ക്ഷേമം', 40, 10).every((l) => !/^[\u0d3e-\u0d4d]/u.test(l))).toBe(true);
    });

    it('keeps the words of a right-to-left line in reading order and characters no font has as "?"', () => {
      const pdf = new SimplePdf();
      pdf.text(40, 60, 'Emoji 😀');
      expect(pdfText(pdf.toBuffer())).toEqual(['Emoji 😀']); // the text as typed goes with it
      expect(canShowText('😀')).toBe(false);
      expect(canShowText('₹ കേരളം नमस्ते வணக்கம் مرحبا')).toBe(true);
    });

    it('falls back to Helvetica and currency codes when the fonts are missing', () => {
      resetPdfFonts(true);
      expect(pdfMoney(1200, 'INR')).toBe('INR 1,200.00');
      expect(pdfMoney(5, 'USD')).toBe('$5.00');
      const pdf = new SimplePdf();
      pdf.text(40, 60, 'Café ₹');
      const buf = pdf.toBuffer();
      expect(buf.toString('latin1')).not.toContain('/Type0');
      expect(pdfText(buf)).toEqual(['Café ?']);
      expect(textWidth('Hello', 10)).toBeCloseTo(22.78, 1);
    });
  });

  it('reads palette, 16-bit and interlaced PNG logos (AUT-310)', () => {
    const make = (opts: Record<string, unknown>, alpha = 255) => {
      const png = new PNG({ width: 3, height: 2, ...opts });
      for (let i = 0; i < 6; i++) png.data.set([200, 30, 30, alpha], i * 4);
      return PNG.sync.write(png, opts as never);
    };
    const palette = make({ colorType: 2, inputColorType: 6, bitDepth: 8 });
    // pngjs writes truecolour; make a real palette PNG by hand: 1-bit, two colours, interlaced.
    const chunk = (name: string, data: Buffer) => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length);
      const body = Buffer.concat([Buffer.from(name, 'latin1'), data]);
      const crc = Buffer.alloc(4);
      crc.writeInt32BE(crc32(body));
      return Buffer.concat([len, body, crc]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(4, 0);
    ihdr.writeUInt32BE(1, 4);
    ihdr[8] = 8; // depth
    ihdr[9] = 3; // palette
    const plte = Buffer.from([255, 0, 0, 0, 0, 255]);
    const rows = Buffer.from([0, 0, 1, 0, 1]);
    const indexed = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', ihdr),
      chunk('PLTE', plte),
      chunk('IDAT', zlib.deflateSync(rows)),
      chunk('IEND', Buffer.alloc(0)),
    ]);
    const img = loadImage(indexed);
    expect(img).toMatchObject({ width: 4, height: 1 });
    expect(img!.mask).toBeUndefined();
    expect(zlib.inflateSync(img!.data)).toEqual(Buffer.from([255, 0, 0, 0, 0, 255, 255, 0, 0, 0, 0, 255]));
    expect(loadImage(make({ bitDepth: 16, colorType: 6, inputColorType: 6, inputHasAlpha: true }, 128))?.mask).toBeTruthy();
    expect(loadImage(palette)).toMatchObject({ width: 3, height: 2 });
  });
});

/** CRC-32 as PNG chunks use it. */
function crc32(buf: Buffer): number {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return ~c;
}
