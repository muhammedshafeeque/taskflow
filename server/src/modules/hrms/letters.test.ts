import { DEFAULT_TEMPLATES, mergeLetter, parseLetter, unknownFields, usesPay, verificationCode } from './letters';
import { pdfText } from '../billing/pdf/pdfText.testUtil';
import { letterPdf, textWidth, toWinAnsi, wrapRuns } from './letterPdf';

describe('HR letters (AUT-185)', () => {
  it('fills fields and leaves a blank for empty ones', () => {
    expect(mergeLetter('Dear {{ name }}, from {{company}}{{nothing}}.', { name: 'Jo', company: 'Acme' })).toBe('Dear Jo, from Acme.');
    expect(unknownFields('{{name}} {{salary}} {{ctc}}')).toEqual(['salary', 'ctc']);
    expect(usesPay('Pay: {{annualCtc}}')).toBe(true);
    expect(usesPay('Hello {{name}}')).toBe(false);
    for (const t of DEFAULT_TEMPLATES) expect(unknownFields(t.body)).toEqual([]);
  });

  it('splits paragraphs and bold runs', () => {
    const p = parseLetter('**To whom** it may concern\n\nLine one\nline two');
    expect(p).toHaveLength(2);
    expect(p[0][0]).toEqual([{ text: 'To whom', bold: true }, { text: ' it may concern', bold: false }]);
    expect(p[1]).toHaveLength(2);
  });

  it('makes codes without look-alike characters', () => {
    const c = verificationCode();
    expect(c).toMatch(/^[A-HJKMNP-Z2-9]{10}$/);
    expect(verificationCode()).not.toBe(c);
  });

  it('replaces characters the PDF fonts lack and wraps lines to the width', () => {
    expect(toWinAnsi('₹ 100 — café 你')).toBe('Rs. 100 \x97 café ?');
    const lines = wrapRuns([{ text: 'word '.repeat(60), bold: false }], 200, 11);
    expect(lines.length).toBeGreaterThan(5);
    for (const l of lines) expect(textWidth(l.map((r) => r.text).join(''), 11)).toBeLessThanOrEqual(200);
  });

  it('writes a PDF with the verification code', async () => {
    const pdf = await letterPdf({
      company: { name: 'Acme' },
      title: 'Employment certificate',
      number: 'LTR-0001',
      date: '26 December 2026',
      paragraphs: parseLetter('Hello (world)'),
      signatory: { name: 'Hana', title: 'HR', typed: true },
      verify: { code: 'ABCD234XYZ', url: 'https://x.test/careers/acme/verify/ABCD234XYZ' },
    });
    const s = pdf.toString('latin1');
    expect(s.startsWith('%PDF-1.4')).toBe(true);
    const text = pdfText(pdf).join('\n');
    expect(text).toContain('Verification code: ABCD234XYZ');
    expect(text).toContain('Hello');
    expect(text).toContain('(world)');
    expect(s.trimEnd().endsWith('%%EOF')).toBe(true);
  });

  it('writes Malayalam names and the rupee sign with the embedded fonts (AUT-399)', async () => {
    const pdf = await letterPdf({
      company: { name: 'അക്മി ടെക്' },
      title: 'Offer letter',
      number: 'LTR-0002',
      date: '2 January 2027',
      paragraphs: parseLetter('Dear **മുഹമ്മദ് ഷഫീഖ്**,\n\nYour annual pay is ₹ 6,00,000.'),
      signatory: { name: 'ഹന', title: 'HR', typed: true },
      verify: { code: 'ABCD234XYZ', url: 'https://x.test/careers/acme/verify/ABCD234XYZ' },
    });
    const s = pdf.toString('latin1');
    expect(s).toContain('NotoSansMalayalam');
    const text = pdfText(pdf).join('\n');
    for (const t of ['അക്മി ടെക്', 'മുഹമ്മദ്', 'ഷഫീഖ്', '₹ 6,00,000.', 'ഹന']) expect(text).toContain(t);
    expect(text).not.toContain('?');
    expect(text).not.toContain('Rs.');
  });
});
