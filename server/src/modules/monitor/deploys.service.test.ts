import { isDeployBranch, parseDeployBody } from './deploys.service';

describe('deploy tracking (AUT-428)', () => {
  it('reads a CI body and refuses one without a commit', () => {
    expect(parseDeployBody({ sha: 'ABCDEF1234567', branch: 'whatsap-auto-bot', author: 'shafeeque', message: 'AUT-428: deploys', repo: 'o/r' })).toMatchObject({
      sha: 'abcdef1234567',
      branch: 'whatsap-auto-bot',
      environment: 'production',
      repo: 'o/r',
    });
    expect(parseDeployBody({ sha: 'abcdef1', commitUrl: 'javascript:alert(1)' }).commitUrl).toBeUndefined();
    expect(parseDeployBody({ sha: 'abcdef1', commitUrl: 'https://github.com/o/r/commit/abcdef1' }).commitUrl).toBe('https://github.com/o/r/commit/abcdef1');
    expect(() => parseDeployBody({ sha: 'not-a-sha' })).toThrow(/commit hash/);
  });

  it('counts pushes to the chosen branches, or to the default branch', () => {
    expect(isDeployBranch('main', [], 'main')).toBe(true);
    expect(isDeployBranch('feature/x', [], 'main')).toBe(false);
    expect(isDeployBranch('whatsap-auto-bot', ['whatsap-auto-bot'], 'main')).toBe(true);
    expect(isDeployBranch('main', ['whatsap-auto-bot'], 'main')).toBe(false);
    expect(isDeployBranch('main', undefined, undefined)).toBe(false);
  });
});
