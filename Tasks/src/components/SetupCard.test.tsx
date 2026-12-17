import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { SetupCard } from './SetupCard';
import { coreApi, type SetupItem } from '../lib/api';

jest.mock('../contexts/useAuth', () => ({ useAuth: () => ({ token: 't' }) }));
jest.mock('../lib/api', () => ({ coreApi: { setupStatus: jest.fn() } }));

const item = (id: string, status: SetupItem['status'], link: string | null = `/${id}`): SetupItem => ({ id, module: 'core', label: id, status, message: `${id} message`, link });
const show = (items: SetupItem[]) => {
  (coreApi.setupStatus as jest.Mock).mockResolvedValue({ success: true, data: { items, open: 0 } });
  return render(<SetupCard />, { wrapper: MemoryRouter });
};
beforeEach(() => localStorage.clear());

describe('SetupCard (AUT-97)', () => {
  it('lists what is open, missing first, with fix links where there are any', async () => {
    show([item('levels', 'warning'), item('done', 'ok'), item('email', 'missing', null)]);
    expect(await screen.findByText('1 of 3 done')).toBeTruthy();
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual([expect.stringContaining('email'), expect.stringContaining('levels')]);
    expect(screen.getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual(['/levels']);
  });

  it('stays hidden until something else needs attention', async () => {
    const first = show([item('a', 'missing')]);
    fireEvent.click(await screen.findByText('Hide'));
    expect(screen.queryByText('Setup')).toBeNull();
    first.unmount();
    show([item('a', 'missing'), item('b', 'missing')]);
    expect(await screen.findByText('0 of 2 done')).toBeTruthy();
  });
});
