import { checkBrandColor, contrastWithWhite } from './brand';
import { applyEmailBrand, BRAND_NAME, tfEmailWrap, tfCta } from '../../services/email.service';

describe('company brand (AUT-247)', () => {
  it('takes a dark enough accent colour and refuses one white text cannot be read on', () => {
    expect(checkBrandColor('#0F766E')).toBe('#0f766e');
    expect(checkBrandColor('#036')).toBe('#003366');
    expect(() => checkBrandColor('#ffeb3b')).toThrow(/hard to read/);
    expect(() => checkBrandColor('teal')).toThrow(/hex colour/);
    expect(contrastWithWhite('#4f46e5')).toBeGreaterThan(4.5);
  });

  it('puts the company name, logo, colour and footer in a customer email', () => {
    const html = tfEmailWrap(`<p>Hello from ${BRAND_NAME}</p>${tfCta('https://x.test/a', 'Open')}`);
    const out = applyEmailBrand(html, { name: 'Acme & Co', color: '#0f766e', logoUrl: 'https://x.test/logo.png', footer: 'Acme Ltd, 1 Road', supportEmail: 'help@acme.test' });
    expect(out).toContain('Hello from Acme &amp; Co');
    expect(out).toContain('automated message from Acme &amp; Co');
    expect(out).toContain('<img src="https://x.test/logo.png"');
    expect(out).toContain('Acme Ltd, 1 Road');
    expect(out).toContain('help@acme.test');
    expect(out).toContain('#0f766e');
    expect(out).not.toContain('#4f46e5');
    expect(out).not.toContain('<!--bn-->');
  });

  it('falls back to the product for emails without a company brand', () => {
    const out = applyEmailBrand(tfEmailWrap('<p>x</p>'));
    expect(out).toContain('automated message from Atrium');
    expect(out).not.toContain('<!--bn-->');
  });
});
