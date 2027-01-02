import { crossedThresholds, daysLeft, parseRdap, registrableDomain, sentKey } from './expiry.service';
import { expiryMatches } from './alert.service';

describe('certificate and domain expiry (AUT-422)', () => {
  const now = new Date('2030-05-01T00:00:00Z');

  it('counts whole days left, negative once expired', () => {
    expect(daysLeft(new Date('2030-05-15T12:00:00Z'), now)).toBe(14);
    expect(daysLeft(new Date('2030-04-30T00:00:00Z'), now)).toBe(-1);
    expect(daysLeft(undefined, now)).toBeNull();
  });

  it('reports each threshold once per expiry date, and starts over for a renewed one', () => {
    const exp = new Date('2030-05-10T00:00:00Z');
    expect(crossedThresholds(9, [30, 14, 7, 1], [], 'ssl', exp)).toEqual([30, 14]);
    const sent = [sentKey('ssl', exp, 30), sentKey('ssl', exp, 14)];
    expect(crossedThresholds(9, [30, 14, 7, 1], sent, 'ssl', exp)).toEqual([]);
    expect(crossedThresholds(6, [30, 14, 7, 1], sent, 'ssl', exp)).toEqual([7]);
    expect(crossedThresholds(-1, [30, 14, 7, 1], [...sent, sentKey('ssl', exp, 7), sentKey('ssl', exp, 1)], 'ssl', exp)).toEqual([0]);
    expect(crossedThresholds(9, [30, 14], sent, 'ssl', new Date('2030-08-01T00:00:00Z'))).toEqual([30, 14]);
  });

  it('finds the registered domain of a host name', () => {
    expect(registrableDomain('api.super20.in')).toBe('super20.in');
    expect(registrableDomain('app.example.co.in')).toBe('example.co.in');
    expect(registrableDomain('www.shop.co.uk')).toBe('shop.co.uk');
    expect(registrableDomain('example.com')).toBe('example.com');
    expect(registrableDomain('10.0.0.1')).toBeNull();
    expect(registrableDomain('intranet')).toBeNull();
  });

  it('reads expiry and registrar from an RDAP answer', () => {
    const r = parseRdap({
      events: [{ eventAction: 'registration', eventDate: '2020-01-01T00:00:00Z' }, { eventAction: 'expiration', eventDate: '2031-01-01T00:00:00Z' }],
      entities: [{ roles: ['registrar'], vcardArray: ['vcard', [['version', {}, 'text', '4.0'], ['fn', {}, 'text', 'GoDaddy.com, LLC']]] }],
    });
    expect(r.expiresAt?.toISOString()).toBe('2031-01-01T00:00:00.000Z');
    expect(r.registrar).toBe('GoDaddy.com, LLC');
    expect(parseRdap({})).toEqual({ expiresAt: undefined, registrar: undefined });
  });

  it('matches cert_expiry rules on the thresholds and kinds they ask for', () => {
    const f = (o: Record<string, string>) => ({ expiryKind: 'ssl', invalid: 'false', thresholds: '', ...o });
    expect(expiryMatches({}, f({ thresholds: '14' }))).toBe(true);
    expect(expiryMatches({ expiryDays: [7] }, f({ thresholds: '30,14' }))).toBe(false);
    expect(expiryMatches({ expiryDays: [7] }, f({ thresholds: '0' }))).toBe(true);
    expect(expiryMatches({ expiryKinds: ['domain'] }, f({ thresholds: '14' }))).toBe(false);
    expect(expiryMatches({}, f({ invalid: 'true' }))).toBe(true);
    expect(expiryMatches({ alertInvalid: false }, f({ invalid: 'true' }))).toBe(false);
  });
});
