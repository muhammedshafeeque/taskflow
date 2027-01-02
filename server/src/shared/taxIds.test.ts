import { TAX_ID_RULES, checkTaxId, taxIdLabel } from './taxIds';

describe('tax ID formats (AUT-268)', () => {
  it('accepts the example of every country in the table', () => {
    for (const r of TAX_ID_RULES) expect([r.country, checkTaxId(r.country, r.example).ok]).toEqual([r.country, true]);
  });

  it('notices a GSTIN with one wrong character, and one for another state', () => {
    expect(checkTaxId('IN', '27AAPFU0939F1ZV').ok).toBe(true);
    expect(checkTaxId('IN', '27AAPFU0939F1ZW')).toMatchObject({ ok: false, problem: expect.stringContaining('check character') });
    expect(checkTaxId('IN', '27AAPFU0939G1ZV').ok).toBe(false);
    expect(checkTaxId('IN', '27AAPFU0939F1Z')).toMatchObject({ ok: false, problem: expect.stringContaining('look like') });
    expect(checkTaxId('IN', '27AAPFU0939F1ZV', { gstStateCode: '32' })).toMatchObject({ ok: false, problem: expect.stringContaining('32') });
    expect(checkTaxId('IN', '27 AAPFU 0939F1ZV', { gstStateCode: '27' }).ok).toBe(true);
  });

  it('accepts older Daman and Diu GSTINs (25) for Dadra and Nagar Haveli and Daman and Diu (26), and nowhere else (AUT-360)', () => {
    expect(checkTaxId('IN', '26AAPFU0939F1ZX', { gstStateCode: '26' }).ok).toBe(true);
    expect(checkTaxId('IN', '25AAPFU0939F1ZZ', { gstStateCode: '26' }).ok).toBe(true);
    expect(checkTaxId('IN', '25AAPFU0939F1ZZ', { gstStateCode: '24' })).toMatchObject({ ok: false, problem: expect.stringContaining('24') });
    expect(checkTaxId('IN', '26AAPFU0939F1ZX', { gstStateCode: '25' }).ok).toBe(false);
  });

  it('checks other countries’ formats and check digits', () => {
    expect(checkTaxId('AE', '100123456700003').ok).toBe(true);
    expect(checkTaxId('AE', '10012345670000').ok).toBe(false);
    expect(checkTaxId('SA', '310123456700003').ok).toBe(true);
    expect(checkTaxId('SA', '210123456700003').ok).toBe(false);
    expect(checkTaxId('GB', 'GB 980 7806 84').ok).toBe(true);
    expect(checkTaxId('GB', 'GB980780685').ok).toBe(false);
    expect(checkTaxId('US', '12-3456789').ok).toBe(true);
    expect(checkTaxId('US', '12-345678').ok).toBe(false);
    expect(checkTaxId('DE', 'DE123456789').ok).toBe(true);
    expect(checkTaxId('DE', '123456789').ok).toBe(true);
    expect(checkTaxId('DE', 'DE12345678').ok).toBe(false);
    expect(checkTaxId('NL', 'NL123456789B01').ok).toBe(true);
    expect(checkTaxId('FR', 'FR1234567890').ok).toBe(false);
  });

  it('names the number after the country, and accepts any text where there is no rule', () => {
    expect(taxIdLabel('IN')).toBe('GSTIN');
    expect(taxIdLabel('AE')).toBe('TRN');
    expect(taxIdLabel('JP')).toBe('Tax ID');
    expect(checkTaxId('JP', 'anything at all').ok).toBe(true);
    expect(checkTaxId(undefined, 'x').ok).toBe(true);
  });
});
