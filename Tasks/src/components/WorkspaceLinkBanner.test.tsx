import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import WorkspaceLinkBanner from './WorkspaceLinkBanner';

const switchWorkspace = jest.fn();
let user: Record<string, unknown> = {};
jest.mock('../contexts/useAuth', () => ({ useAuth: () => ({ user, switchWorkspace }) }));
const at = (url: string, reload = jest.fn()) => {
  render(<MemoryRouter initialEntries={[url]}><WorkspaceLinkBanner reload={reload} /></MemoryRouter>);
  return reload;
};
beforeEach(() => {
  switchWorkspace.mockReset();
  user = { userType: 'taskflow', activeOrganizationId: 'a', organizations: [{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }] };
});

describe('WorkspaceLinkBanner (AUT-342)', () => {
  it('says nothing for a link to the active workspace', () => {
    at('/projects?ws=a');
    expect(screen.queryByRole('status')).toBeNull();
  });
  it('offers to switch to another workspace I belong to', async () => {
    switchWorkspace.mockResolvedValue({ ok: true });
    const reload = at('/issues/1?ws=b');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Switch to Beta' })); });
    expect(switchWorkspace).toHaveBeenCalledWith('b');
    expect(reload).toHaveBeenCalled();
  });
  it('for a workspace I am not in, says so without naming it', () => {
    at('/issues/1?ws=zzz');
    expect(screen.getByRole('status').textContent).toContain("you're not a member of");
    expect(screen.queryByRole('button', { name: /Switch/ })).toBeNull();
  });
});
