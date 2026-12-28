import { stateOf, type Mailbox } from './mailboxState';

const base: Mailbox = {
  id: '1', name: 'Support', address: 'support@x.com', displayName: '', imap: { host: 'imap.x.com', port: 993, secure: true, user: '' }, smtp: null,
  hasPassword: true, hasSmtpPassword: false, folder: 'INBOX', intervalMinutes: 1, defaultQueue: 'email', defaultPriority: 'medium', acknowledge: true, active: true,
  lastCheckAt: null, lastSuccessAt: null, lastError: null, failures: 0, paused: false,
};

describe('support mailbox state (AUT-250)', () => {
  it('says when a mailbox is off, paused or failing', () => {
    expect(stateOf({ ...base, active: false })).toBe('Off');
    expect(stateOf({ ...base, paused: true, failures: 5, lastError: 'Authentication failed' })).toBe('Paused after 5 failed checks: Authentication failed');
    expect(stateOf({ ...base, lastError: 'timeout' })).toBe('Last check failed: timeout');
    expect(stateOf(base)).toBe('Checked never');
  });
});
