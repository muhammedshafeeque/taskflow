/** AUT-261: phone numbers read the way people type them, with their international form saved beside them. */
import { callingCodes, phoneE164, phonePlanOf, readPhone, whatsappDigits } from './phone';
import manifest from './lists/manifest.json';

describe('reading phone numbers', () => {
  it('India: the national 0 is dropped and +91 added; the typed text is not needed again', () => {
    expect(readPhone('098765 43210', 'IN')).toMatchObject({ e164: '+919876543210', country: 'IN', valid: true, warning: null });
    for (const typed of ['9876543210', '+91 98765 43210', '+91-98765-43210', '919876543210', '0091 98765 43210', '+91 0 98765 43210']) {
      expect(phoneE164(typed, 'IN')).toBe('+919876543210');
    }
    expect(phoneE164('098765 43210', 'India')).toBe('+919876543210');
  });

  it('UAE: mobiles and landlines, with country names people use', () => {
    expect(phoneE164('050 123 4567', 'AE')).toBe('+971501234567');
    expect(phoneE164('+971 50 123 4567')).toBe('+971501234567');
    expect(phoneE164('04 123 4567', 'UAE')).toBe('+97141234567');
    expect(phoneE164('00971 50 123 4567', 'IN')).toBe('+971501234567');
    expect(phoneE164('٠٥٠١٢٣٤٥٦٧', 'AE')).toBe('+971501234567');
  });

  it('UK: the (0) in an international number is not dialled', () => {
    expect(phoneE164('020 7946 0958', 'GB')).toBe('+442079460958');
    expect(phoneE164('+44 (0)20 7946 0958')).toBe('+442079460958');
    expect(phoneE164('07911 123456', 'United Kingdom')).toBe('+447911123456');
  });

  it('US and Canada share +1; the area code tells them apart', () => {
    expect(readPhone('(415) 555-2671', 'US')).toMatchObject({ e164: '+14155552671', country: 'US' });
    expect(phoneE164('1-415-555-2671', 'US')).toBe('+14155552671');
    expect(readPhone('+1 416 555 0123')).toMatchObject({ e164: '+14165550123', country: 'CA' });
    expect(phoneE164('011 44 20 7946 0958', 'US')).toBe('+442079460958');
  });

  it('never refuses a number: it warns, and keeps no international form when it cannot be sure', () => {
    expect(readPhone('1234', 'IN')).toMatchObject({ e164: null, warning: expect.stringMatching(/short or internal/) });
    expect(readPhone('9876543210')).toMatchObject({ e164: null, warning: expect.stringMatching(/country code/) });
    expect(readPhone('+999 123456')).toMatchObject({ e164: null, warning: expect.any(String) });
    expect(readPhone('call reception', 'IN')).toMatchObject({ e164: null, warning: expect.any(String) });
    expect(readPhone('', 'IN')).toMatchObject({ e164: null, warning: null });
    expect(readPhone('98765', 'GB').e164).toBeNull();
  });

  it('keeps an extension apart from the number', () => {
    expect(readPhone('+91 98765 43210 ext 12')).toMatchObject({ e164: '+919876543210', extension: '12' });
    expect(readPhone('020 7946 0958 x204', 'GB')).toMatchObject({ e164: '+442079460958', extension: '204' });
  });

  it('gives WhatsApp the digits of the international form', () => {
    expect(whatsappDigits('098765 43210', 'IN')).toBe('919876543210');
  });

  it('ships every country plan and credits libphonenumber', () => {
    expect(phonePlanOf('IN')).toMatchObject({ callingCode: '91', nationalPrefix: '0' });
    expect(phonePlanOf('UAE')?.callingCode).toBe('971');
    expect(callingCodes().find((c) => c.iso2 === 'AE')).toMatchObject({ name: 'United Arab Emirates', callingCode: '971' });
    const entry = (manifest.dataSets as Array<{ id: string; source: { licence: string }; credit: string }>).find((d) => d.id === 'phonePlans');
    expect(entry?.source.licence).toBe('Apache-2.0');
    expect(entry?.credit).toMatch(/libphonenumber/);
  });
});
