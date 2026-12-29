import { checkIban, groupIban, usesIban, IBAN_EXAMPLES } from './iban';

describe('IBAN check by country (AUT-271)', () => {
  it('accepts every example IBAN from the registry', () => {
    const failed = Object.entries(IBAN_EXAMPLES).filter(([, iban]) => !checkIban(iban).ok);
    expect(failed).toEqual([]);
    expect(Object.keys(IBAN_EXAMPLES).length).toBeGreaterThan(80);
  });

  it('checks UAE, Saudi Arabia, Germany and UK IBANs, and says what is wrong', () => {
    expect(checkIban('AE07 0331 2345 6789 0123 456')).toMatchObject({ ok: true, country: 'AE', bankCode: '033' });
    expect(checkIban('SA03 8000 0000 6080 1016 7519')).toMatchObject({ ok: true, country: 'SA', bankCode: '80' });
    expect(checkIban('DE89 3704 0044 0532 0130 00')).toMatchObject({ ok: true, country: 'DE', bankCode: '37040044' });
    expect(checkIban('GB29 NWBK 6016 1331 9268 19')).toMatchObject({ ok: true, country: 'GB', bankCode: 'NWBK', branchCode: '601613' });

    const short = checkIban('AE07033123456789012345');
    expect(short).toMatchObject({ ok: false, reason: 'length', expectedLength: 23 });
    expect(!short.ok && short.message).toBe('An IBAN from United Arab Emirates has 23 characters; this one has 22');
    expect(checkIban('SA0380000000608010167519X')).toMatchObject({ ok: false, reason: 'length', expectedLength: 24 });
    expect(checkIban('GB29NWB160161331926819')).toMatchObject({ ok: false, reason: 'layout' });
    expect(checkIban('DE00370400440532013000')).toMatchObject({ ok: false, reason: 'check_digits' });
    expect(checkIban('IN12345678901234567890')).toMatchObject({ ok: false, reason: 'country', country: 'IN' });
    expect(checkIban('hello')).toMatchObject({ ok: false, reason: 'shape' });
  });

  it('knows which countries use IBAN, and writes IBANs in groups of four', () => {
    expect(usesIban('ae')).toBe(true);
    expect(usesIban('IN')).toBe(false);
    expect(usesIban('US')).toBe(false);
    expect(groupIban('gb29nwbk60161331926819')).toBe('GB29 NWBK 6016 1331 9268 19');
  });
});
