import { isApplePlatform, modKeyName, shortcutLabel } from './shortcutKeys';

describe('shortcut labels for the platform (AUT-279)', () => {
  const linux = { platform: 'Linux x86_64', userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' };
  const windows = { platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' };
  const mac = { platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)' };

  it('shows Ctrl on Linux and Windows, and ⌘ on Apple devices', () => {
    expect(shortcutLabel('k', 'key', linux)).toBe('Ctrl K');
    expect(shortcutLabel('k', 'text', windows)).toBe('Ctrl+K');
    expect(shortcutLabel('k', 'key', mac)).toBe('⌘K');
    expect(shortcutLabel('s', 'text', mac)).toBe('⌘S');
    expect(modKeyName(linux)).toBe('Ctrl');
    expect(modKeyName({ platform: 'iPhone' })).toBe('⌘');
  });

  it('prefers the newer platform hint and falls back to the user agent', () => {
    expect(isApplePlatform({ userAgentData: { platform: 'Linux' }, platform: 'MacIntel' })).toBe(false);
    expect(isApplePlatform({ userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)' })).toBe(true);
    expect(isApplePlatform({ userAgent: 'Mozilla/5.0 (X11; CrOS x86_64)' })).toBe(false);
    expect(isApplePlatform(undefined)).toBe(false);
  });
});
