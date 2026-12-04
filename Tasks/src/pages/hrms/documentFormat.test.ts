import { documentPill, docName, expiryText, fileSize } from './documentFormat';

describe('employee document labels (AUT-63)', () => {
  it('shows expiry first, then what still has to happen', () => {
    expect(documentPill({ status: 'verified', expiry: 'expired' })).toEqual({ label: 'expired', tone: 'red' });
    expect(documentPill({ status: 'submitted', expiry: 'valid' })).toEqual({ label: 'to check', tone: 'amber' });
    expect(documentPill({ status: 'verified', expiry: 'expiring' })).toEqual({ label: 'expires soon', tone: 'amber' });
    expect(documentPill({ status: 'verified', expiry: 'none' })).toEqual({ label: 'verified', tone: 'green' });
  });

  it('describes expiry and size', () => {
    const today = new Date(2026, 11, 4);
    expect(expiryText(null, today)).toBe('no expiry');
    expect(expiryText('2026-12-04T00:00:00.000Z', today)).toBe('expires today');
    expect(expiryText('2026-12-14T00:00:00.000Z', today)).toBe('expires 2026-12-14 · in 10 days');
    expect(expiryText('2026-12-01T00:00:00.000Z', today)).toBe('expired 2026-12-01');
    expect(fileSize(2_500_000)).toBe('2.4 MB');
    expect(docName({ type: 'Certificate', title: 'AWS' })).toBe('AWS (Certificate)');
  });
});
