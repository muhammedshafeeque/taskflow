import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import PermissionExceptions from './PermissionExceptions';
import { coreApi, usersApi } from '../lib/api';

jest.mock('../contexts/useAuth', () => ({ useAuth: () => ({ token: 't', user: { id: 'me', permissions: ['auth.user.update'] } }) }));
jest.mock('../lib/api', () => ({ coreApi: { people: jest.fn() }, usersApi: { exceptions: jest.fn(), reviewException: jest.fn() } }));

it('lists exceptions and keeps or removes one on review (AUT-99)', async () => {
  const row = { user: { _id: 'u1', name: 'Sara', email: '' }, permission: 'a.b', label: 'See deals', group: 'CRM', effect: 'grant', reason: 'Cover', grantedBy: 'Adam', grantedAt: null, expiresAt: null, lastDay: '2027-01-05', reviewedBy: null, reviewedAt: null };
  (coreApi.people as jest.Mock).mockResolvedValue({ success: true, data: [] });
  (usersApi.exceptions as jest.Mock).mockResolvedValue({ success: true, data: [row, { ...row, user: { _id: 'me', name: 'Me', email: '' } }] });
  (usersApi.reviewException as jest.Mock).mockResolvedValue({ success: true, data: null });
  render(<MemoryRouter><PermissionExceptions /></MemoryRouter>);
  expect(await screen.findByText('Sara')).toBeTruthy();
  // Not on your own exception.
  expect(screen.getAllByText('Review')).toHaveLength(1);

  fireEvent.click(screen.getByText('Review'));
  fireEvent.click(screen.getByText('Keep'));
  await waitFor(() => expect(usersApi.reviewException).toHaveBeenLastCalledWith('u1', { permission: 'a.b', effect: 'grant', action: 'keep', reason: 'Cover' }, 't'));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

  fireEvent.click(screen.getByText('Review'));
  fireEvent.click(screen.getByText('Remove exception'));
  await waitFor(() => expect(usersApi.reviewException).toHaveBeenLastCalledWith('u1', { permission: 'a.b', effect: 'grant', action: 'remove' }, 't'));

  fireEvent.click(screen.getByRole('checkbox'));
  await waitFor(() => expect(usersApi.exceptions).toHaveBeenLastCalledWith({ userId: '', permission: '', expiring: '1' }, 't'));
});
