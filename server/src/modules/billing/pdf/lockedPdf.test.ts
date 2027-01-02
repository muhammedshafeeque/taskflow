/** AUT-419: the Unicode PDF writer can lock a file with a password, and emailed payslips use it. */
import { SimplePdf } from './simplePdf';
import { textLinesPdf } from './textLinesPdf';
import { pdfText, unlockPdf } from './pdfText.testUtil';
import { payslipPdf } from '../../hrms/payslipDelivery.service';

describe('locked Unicode PDFs (AUT-419)', () => {
  it('encrypts every stream and string, and the password opens it', () => {
    const pdf = new SimplePdf();
    pdf.text(40, 60, 'മുഹമ്മദ് ഷഫീഖ്', { size: 14 });
    pdf.text(40, 80, 'Net pay ₹42,000.00');
    const locked = pdf.toBuffer({ title: 'Payslip', password: 'E1-01042024' });
    const s = locked.toString('latin1');
    expect(s).toMatch(/\/Encrypt \d+ 0 R/);
    expect(s).toContain('/Filter /Standard /V 2 /R 3 /Length 128');
    // No text, font name string or font map can be read without the password.
    expect(s).not.toContain('(Adobe)');
    expect(s).not.toContain('(Autrium)');
    expect(s).not.toContain('beginbfchar');
    // The page streams can't even be unpacked without the key.
    expect(() => pdfText(locked)).toThrow();

    expect(unlockPdf(locked, 'wrong')).toBeNull();
    const open = unlockPdf(locked, 'E1-01042024')!;
    expect(pdfText(open)).toEqual(['മുഹമ്മദ് ഷഫീഖ്\nNet pay ₹42,000.00']);
  });

  it('writes the same file as before without a password', () => {
    const s = textLinesPdf([{ text: 'Hello', right: '₹10.00' }]).toString('latin1');
    expect(s).not.toContain('/Encrypt');
    expect(s).toContain('(Adobe)');
    expect(pdfText(textLinesPdf([{ text: 'Hello', right: '₹10.00' }]))).toEqual(['Hello\n₹10.00']);
  });

  it('draws a protected payslip with a Malayalam name and the rupee sign', () => {
    const slip = {
      name: 'അനു മാത്യു',
      employeeCode: 'E7',
      designation: 'Engineer',
      currency: 'INR',
      workingDays: 22,
      lopDays: 0,
      earnings: [{ name: 'അടിസ്ഥാന ശമ്പളം', amount: 30000 }],
      deductions: [{ name: 'PF', amount: 1800 }],
      gross: 30000,
      totalDeductions: 1800,
      net: 28200,
    };
    const locked = payslipPdf('ഇൻഫാസ് ഐടി', '2026-12', 'finalized', slip as never, 'E7-01042024');
    expect(locked.toString('latin1')).toContain('/Encrypt');
    expect(unlockPdf(locked, 'nope')).toBeNull();
    const text = pdfText(unlockPdf(locked, 'E7-01042024')!).join('\n');
    expect(text).toContain('ഇൻഫാസ് ഐടി');
    expect(text).toContain('അനു മാത്യു');
    expect(text).toContain('അടിസ്ഥാന ശമ്പളം');
    expect(text).toContain('₹30,000.00');
    expect(text).toContain('₹28,200.00');
    expect(text).not.toContain('?');
    expect(text).not.toContain('Rs.');
  });
});
