import crypto from 'crypto';
import { buildPdf, objectKey, rc4, securityValues, textPages } from './simplePdf';

describe('simple PDF writer (AUT-189)', () => {
  it('writes a readable PDF without a password', () => {
    const pdf = buildPdf(textPages([{ text: 'Payslip for December 2026', bold: true, size: 14 }, { text: 'Net pay', right: '1,000.00' }])).toString('latin1');
    expect(pdf.startsWith('%PDF-1.4')).toBe(true);
    expect(pdf).toContain('(Payslip for December 2026) Tj');
    expect(pdf).not.toContain('/Encrypt');
  });

  it('protects every page with the password, and the same password opens it', () => {
    const pdf = buildPdf(textPages([{ text: 'Net pay 4,200.00' }]), { password: 'E1-01012024' });
    const s = pdf.toString('latin1');
    expect(s).toContain('/Encrypt 5 0 R');
    expect(s).not.toContain('Net pay 4,200.00');
    // Reading it back the way a PDF reader does: rebuild the key from the password and the file id, check U, decrypt.
    const id = Buffer.from(/\/ID \[<([0-9a-f]+)>/.exec(s)![1], 'hex');
    const O = Buffer.from(/\/O <([0-9a-f]+)>/.exec(s)![1], 'hex');
    const U = Buffer.from(/\/U <([0-9a-f]+)>/.exec(s)![1], 'hex');
    const pad = Buffer.from('28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a', 'hex');
    const keyFor = (pw: string) => {
      const p = Buffer.alloc(4);
      p.writeInt32LE(-1852);
      let k = crypto.createHash('md5').update(Buffer.concat([Buffer.concat([Buffer.from(pw, 'latin1'), pad]).subarray(0, 32), O, p, id])).digest();
      for (let i = 0; i < 50; i++) k = crypto.createHash('md5').update(k.subarray(0, 16)).digest();
      return k.subarray(0, 16);
    };
    const checkU = (key: Buffer) => {
      let u = rc4(key, crypto.createHash('md5').update(Buffer.concat([pad, id])).digest());
      for (let i = 1; i <= 19; i++) u = rc4(Buffer.from(key.map((b) => b ^ i)), u);
      return u.equals(U.subarray(0, 16));
    };
    expect(checkU(keyFor('E1-01012024'))).toBe(true);
    expect(checkU(keyFor('wrong'))).toBe(false);
    const start = s.indexOf('6 0 obj');
    const body = s.slice(s.indexOf('stream\n', start) + 7, s.indexOf('\nendstream', start));
    expect(rc4(objectKey(keyFor('E1-01012024'), 6), Buffer.from(body, 'latin1')).toString('latin1')).toContain('(Net pay 4,200.00) Tj');
    expect(securityValues('a', 'b', id).U).toHaveLength(32);
  });
});
