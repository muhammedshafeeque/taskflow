/**
 * A small PDF writer for text documents (AUT-189): A4 pages of drawing operators with the standard Helvetica fonts,
 * and optional password protection with the PDF standard security handler (revision 3, 128-bit RC4), which every
 * PDF reader opens after asking for the password.
 */
import crypto from 'crypto';

export const PAGE = { W: 595.28, H: 841.89 };

/** PDF string escaping for text placed with Tj. */
export const pdfEsc = (s: string) => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)').replace(/[\r\n]+/g, ' ');

const md5 = (...parts: Buffer[]) => crypto.createHash('md5').update(Buffer.concat(parts)).digest();

/** RC4, written out: Node's OpenSSL 3 may not offer it. */
export function rc4(key: Buffer, data: Buffer): Buffer {
  const s = Array.from({ length: 256 }, (_, i) => i);
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + s[i] + key[i % key.length]) & 255;
    [s[i], s[j]] = [s[j], s[i]];
  }
  const out = Buffer.alloc(data.length);
  let i = 0;
  j = 0;
  for (let k = 0; k < data.length; k++) {
    i = (i + 1) & 255;
    j = (j + s[i]) & 255;
    [s[i], s[j]] = [s[j], s[i]];
    out[k] = data[k] ^ s[(s[i] + s[j]) & 255];
  }
  return out;
}

const PAD = Buffer.from('28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a', 'hex');
const padPw = (pw: string) => Buffer.concat([Buffer.from(pw, 'latin1'), PAD]).subarray(0, 32);
/** Print and high-quality print allowed; changing and copying not. */
export const PDF_PERMISSIONS = -1852;

/** The values the standard security handler needs, from the user and owner passwords and the file id. */
export function securityValues(userPassword: string, ownerPassword: string, id: Buffer) {
  // Owner key (algorithm 3).
  let h = md5(padPw(ownerPassword));
  for (let i = 0; i < 50; i++) h = md5(h);
  const okey = h.subarray(0, 16);
  let o = rc4(okey, padPw(userPassword));
  for (let i = 1; i <= 19; i++) o = rc4(Buffer.from(okey.map((b) => b ^ i)), o);
  // File key (algorithm 2).
  const p = Buffer.alloc(4);
  p.writeInt32LE(PDF_PERMISSIONS);
  let k = md5(padPw(userPassword), o, p, id);
  for (let i = 0; i < 50; i++) k = md5(k.subarray(0, 16));
  const key = k.subarray(0, 16);
  // User value (algorithm 5).
  let u = rc4(key, md5(PAD, id));
  for (let i = 1; i <= 19; i++) u = rc4(Buffer.from(key.map((b) => b ^ i)), u);
  return { key, O: o, U: Buffer.concat([u, Buffer.alloc(16)]) };
}

/** The key for one object's strings and streams. */
export function objectKey(key: Buffer, num: number, gen = 0): Buffer {
  const extra = Buffer.from([num & 255, (num >> 8) & 255, (num >> 16) & 255, gen & 255, (gen >> 8) & 255]);
  return md5(key, extra).subarray(0, Math.min(key.length + 5, 16));
}

/**
 * The pages as a PDF file. Fonts: F1 Helvetica, F2 Helvetica-Bold. With a password, every page stream is encrypted
 * and the file can't be read without it.
 */
export function buildPdf(pages: string[], opts: { password?: string; title?: string } = {}): Buffer {
  const id = crypto.randomBytes(16);
  const sec = opts.password ? securityValues(opts.password, crypto.randomBytes(16).toString('hex'), id) : null;
  const objects: Buffer[] = [];
  const add = (body: string | Buffer) => objects.push(typeof body === 'string' ? Buffer.from(body, 'latin1') : body);
  // 1 catalog, 2 pages, 3 and 4 fonts, 5 the encryption dictionary, then a content stream and a page per page.
  const kids = pages.map((_, i) => `${5 + i * 2 + 2} 0 R`).join(' ');
  add('<< /Type /Catalog /Pages 2 0 R >>');
  add(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  add(sec ? `<< /Filter /Standard /V 2 /R 3 /Length 128 /P ${PDF_PERMISSIONS} /O <${sec.O.toString('hex')}> /U <${sec.U.toString('hex')}> >>` : '<< >>');
  for (let i = 0; i < pages.length; i++) {
    const num = objects.length + 1;
    let content: Buffer = Buffer.from(pages[i], 'latin1');
    if (sec) content = rc4(objectKey(sec.key, num), content);
    add(Buffer.concat([Buffer.from(`<< /Length ${content.length} >>\nstream\n`, 'latin1'), content, Buffer.from('\nendstream', 'latin1')]));
    add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE.W} ${PAGE.H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${num} 0 R >>`);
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
  const hex = id.toString('hex');
  chunks.push(Buffer.from(`${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R${sec ? ' /Encrypt 5 0 R' : ''} /ID [<${hex}> <${hex}>] >>\nstartxref\n${pos}\n%%EOF\n`, 'latin1'));
  return Buffer.concat(chunks);
}

/** Lay out lines of text into pages: each line is [x, size, bold, text]. */
export function textPages(lines: Array<{ x?: number; size?: number; bold?: boolean; text: string; right?: string; gap?: number }>, margin = 56): string[] {
  const pages: string[] = [];
  let ops: string[] = [];
  let y = PAGE.H - margin;
  for (const l of lines) {
    const size = l.size ?? 10;
    const lead = size + 5 + (l.gap ?? 0);
    if (y - lead < margin) {
      pages.push(ops.join('\n'));
      ops = [];
      y = PAGE.H - margin;
    }
    y -= lead;
    const font = l.bold ? 'F2' : 'F1';
    ops.push(`0 g BT /${font} ${size} Tf ${(margin + (l.x ?? 0)).toFixed(2)} ${y.toFixed(2)} Td (${pdfEsc(l.text)}) Tj ET`);
    if (l.right !== undefined) {
      const approx = l.right.length * size * 0.52;
      ops.push(`0 g BT /${font} ${size} Tf ${(PAGE.W - margin - approx).toFixed(2)} ${y.toFixed(2)} Td (${pdfEsc(l.right)}) Tj ET`);
    }
  }
  pages.push(ops.join('\n'));
  return pages;
}
