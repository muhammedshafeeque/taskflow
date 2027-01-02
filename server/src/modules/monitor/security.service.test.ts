import { authEventOf, ipRange, newLocation, newLocationMatches, normalizeIp } from './security.service';
import { incidentKey } from './incidents.service';

describe('security monitoring helpers (AUT-434)', () => {
  it('reads IPs and their ranges', () => {
    expect(normalizeIp('::ffff:10.1.2.3')).toBe('10.1.2.3');
    expect(normalizeIp('203.0.113.9:443')).toBe('203.0.113.9');
    expect(normalizeIp('198.51.100.7, 10.0.0.1')).toBe('198.51.100.7');
    expect(normalizeIp('999.1.1.1')).toBeUndefined();
    expect(normalizeIp('not an ip')).toBeUndefined();
    expect(normalizeIp('2001:DB8:85a3::8a2e:370:7334')).toBe('2001:db8:85a3::8a2e:370:7334');
    expect(ipRange('203.0.113.9')).toBe('203.0.113.0/24');
    expect(ipRange('2001:db8:85a3::8a2e:370:7334')).toBe('2001:db8:85a3::/48');
    expect(ipRange('2001:db8::1')).toBe('2001:db8:0::/48');
    expect(ipRange(undefined)).toBeUndefined();
  });

  it('knows the sign-in events', () => {
    expect(authEventOf('auth.login_failure')).toBe('login_failure');
    expect(authEventOf('LOGIN')).toBe('login_success');
    expect(authEventOf('password_reset')).toBe('password_reset');
    expect(authEventOf('logout')).toBeNull();
  });

  it('flags a new country first, then a new range, only for users seen before', () => {
    expect(newLocation(null, { country: 'IN', range: '1.2.3.0/24' })).toBeNull();
    const p = { countries: ['IN'], ranges: ['1.2.3.0/24'], successes: 3 };
    expect(newLocation(p, { country: 'IN', range: '1.2.3.0/24' })).toBeNull();
    expect(newLocation(p, { country: 'US', range: '9.9.9.0/24' })).toBe('country');
    expect(newLocation(p, { country: 'IN', range: '9.9.9.0/24' })).toBe('ip_range');
    expect(newLocation({ countries: [], ranges: ['1.2.3.0/24'], successes: 1 }, { country: 'US' })).toBeNull();
    expect(newLocationMatches({ locationKinds: ['country'] }, { newLocation: 'ip_range' })).toBe(false);
    expect(newLocationMatches({}, { newLocation: 'ip_range' })).toBe(true);
    expect(newLocationMatches({}, {})).toBe(false);
  });

  it('groups a brute-force run and a burst from one IP as one incident', () => {
    const ctx = { kind: 'auth' as const, appId: 'a1', projectId: 'p1', fields: { userId: 'u1', ip: '1.2.3.4' } };
    expect(incidentKey('security_failed_logins', ctx)).toBe('authfail:a1:u1');
    expect(incidentKey('security_http_burst', { ...ctx, kind: 'http' })).toBe('denied:a1:1.2.3.4');
    expect(incidentKey('security_new_location', ctx)).toBeNull();
  });
});
