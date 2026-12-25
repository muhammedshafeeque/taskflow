import { signedOutDevicesText } from './signedOutDevices';

describe('signedOutDevicesText (AUT-171)', () => {
  it('says nothing when no other session was ended', () => {
    expect(signedOutDevicesText(0)).toBe('');
    expect(signedOutDevicesText(undefined)).toBe('');
    expect(signedOutDevicesText(null)).toBe('');
  });
  it('counts devices', () => {
    expect(signedOutDevicesText(1)).toBe('Signed out on 1 other device.');
    expect(signedOutDevicesText(3)).toBe('Signed out on 3 other devices.');
  });
});
