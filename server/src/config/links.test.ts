jest.mock('./env', () => ({ env: { appUrl: 'https://work.example.com/', apiPublicUrl: 'https://api.example.com' } }));
import { apiLink, appLink } from './links';

describe('link builders (AUT-248)', () => {
  it('build app and API links from the configured addresses', () => {
    expect(appLink()).toBe('https://work.example.com');
    expect(appLink('/portal/requests/1')).toBe('https://work.example.com/portal/requests/1');
    expect(appLink('login')).toBe('https://work.example.com/login');
    expect(apiLink('/api/webhooks/azure-devops/p1')).toBe('https://api.example.com/api/webhooks/azure-devops/p1');
  });
});
