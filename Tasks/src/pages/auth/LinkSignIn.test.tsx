/** AUT-316: the page that asks for proof before connecting a sign-in. */
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { LinkSignIn } from './LinkSignIn';
import { api } from '../../lib/api';

jest.mock('../../lib/api', () => ({ api: { get: jest.fn(), post: jest.fn() } }));

it('offers the password and the emailed link, and says what happened', async () => {
  (api.get as jest.Mock).mockResolvedValue({ success: true, data: { provider: 'google', label: 'Google', accountEmail: 'd***@ours.com', hasPassword: true } });
  (api.post as jest.Mock).mockResolvedValue({ success: true, data: { linked: true } });
  render(
    <MemoryRouter initialEntries={['/auth/link?token=t1']}>
      <LinkSignIn />
    </MemoryRouter>
  );
  await screen.findByText(/There is already an account for d\*\*\*@ours.com/);
  expect(screen.getByText('Send a link to d***@ours.com instead')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Password of that account'), { target: { value: 'secret' } });
  fireEvent.click(screen.getByText('Connect with my password'));
  await waitFor(() => expect(api.post).toHaveBeenCalledWith('/auth/link/t1/password', { password: 'secret' }));
  await screen.findByText('Google is connected to your account. Sign in with it again to continue.');
});
