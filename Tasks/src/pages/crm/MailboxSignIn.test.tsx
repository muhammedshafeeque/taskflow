import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { MailboxSettings } from './CrmSalesTools';
import { openSignIn, signInNotice } from './mailSignIn';
import { api } from '../../lib/api';

jest.mock('../../lib/api', () => ({ api: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() } }));
jest.mock('../../contexts/useAuth', () => ({
  useAuth: () => ({ token: 't', user: { id: 'u1', name: 'Kim', email: 'kim@acme.test', permissions: ['mailbox:read'] } }),
}));
jest.mock('./mailSignIn', () => ({ ...jest.requireActual('./mailSignIn'), openSignIn: jest.fn() }));
jest.mock('../../utils/moduleAccess', () => ({ canAny: () => true }));

const oauthRow = {
  _id: 'a1',
  emailAddress: 'kim@acme.test',
  authType: 'oauth',
  oauthProvider: 'microsoft',
  userId: { _id: 'u1', name: 'Kim' },
  syncEnabled: true,
  lastError: 'Microsoft 365 sign-in ended. Sign in again in Email sync.',
  crmOnly: true,
  shareWithTeam: true,
};

function Where() {
  return <p data-testid="where">{useLocation().search}</p>;
}

function mount(path = '/crm/email-sync') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route
          path="/crm/email-sync"
          element={
            <>
              <MailboxSettings />
              <Where />
            </>
          }
        />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  (api.get as jest.Mock).mockImplementation((url: string) =>
    Promise.resolve(
      url.startsWith('/mail/accounts/oauth/providers')
        ? { success: true, data: [{ provider: 'microsoft', label: 'Microsoft 365', available: true }, { provider: 'google', label: 'Google', available: false }] }
        : { success: true, data: [oauthRow] },
    ),
  );
});

it('offers only the sign-ins set up on the server and starts one (AUT-414)', async () => {
  (api.post as jest.Mock).mockResolvedValue({ success: true, data: { url: 'https://login.example.test/start' } });
  mount();
  fireEvent.click(await screen.findByText('Sign in with Microsoft 365'));
  expect(screen.queryByText('Sign in with Google')).toBeNull();
  await waitFor(() => expect(openSignIn).toHaveBeenCalledWith('https://login.example.test/start'));
  expect((api.post as jest.Mock).mock.calls[0].slice(0, 2)).toEqual(['/mail/accounts/oauth/microsoft/start', {}]);
});

it('shows a signed-in mailbox and lets its owner sign in again after it fails', async () => {
  (api.post as jest.Mock).mockResolvedValue({ success: true, data: { url: 'https://login.example.test/again' } });
  mount();
  expect(await screen.findByText(/Signed in with Microsoft 365/)).toBeTruthy();
  expect(screen.getByText(/Sign in again in Email sync/)).toBeTruthy();
  fireEvent.click(screen.getByText('Sign in again'));
  await waitFor(() => expect(api.post).toHaveBeenCalledWith('/mail/accounts/oauth/microsoft/start', { accountId: 'a1' }, 't'));
});

it('shows the result the sign-in came back with, then clears it from the address', async () => {
  mount('/crm/email-sync?mailbox=failed&mailboxMessage=Sign%20in%20with%20kim%40acme.test');
  expect((await screen.findByRole('status')).textContent).toContain('Sign in with kim@acme.test');
  await waitFor(() => expect(screen.getByTestId('where').textContent).toBe(''));
});

it('saves a signed-in mailbox without servers or a password', async () => {
  (api.patch as jest.Mock).mockResolvedValue({ success: true, data: {} });
  mount();
  fireEvent.click(await screen.findByText('Settings'));
  expect(screen.queryByText('IMAP host')).toBeNull();
  fireEvent.click(screen.getByText('Save'));
  await waitFor(() => expect(api.patch).toHaveBeenCalled());
  const body = (api.patch as jest.Mock).mock.calls[0][1];
  expect(body.imap).toBeUndefined();
  expect(body.imapPassword).toBeUndefined();
});

it('words the return result', () => {
  expect(signInNotice(null, null)).toBeNull();
  expect(signInNotice('connected', null)).toEqual({ ok: true, text: 'Mailbox connected.' });
  expect(signInNotice('failed', 'Cancelled.')).toEqual({ ok: false, text: 'Cancelled.' });
});
