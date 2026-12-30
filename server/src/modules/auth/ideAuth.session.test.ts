import { isAllowedIdeRedirectUri } from './ideAuth.session';

describe('ideAuth.session', () => {
  it('allows vscode and cursor redirect URIs for atrium-workbench', () => {
    expect(isAllowedIdeRedirectUri('vscode://atrium.atrium-workbench/auth-callback')).toBe(true);
    expect(isAllowedIdeRedirectUri('cursor://atrium.atrium-workbench/auth-callback')).toBe(true);
    expect(isAllowedIdeRedirectUri('vscode://atrium.atrium-workbench')).toBe(true);
    expect(isAllowedIdeRedirectUri('https://evil.example/callback')).toBe(false);
    expect(isAllowedIdeRedirectUri('vscode://other.extension/auth')).toBe(false);
  });
});
