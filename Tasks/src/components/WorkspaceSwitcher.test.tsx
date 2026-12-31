import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import WorkspaceSwitcher from './WorkspaceSwitcher';

const switchWorkspace = jest.fn();
const orgs = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `w${i}`, name: `Workspace ${i}`, slug: `w${i}`, role: 'org_member' }));
let user: Record<string, unknown> = {};
jest.mock('../contexts/useAuth', () => ({ useAuth: () => ({ user, token: 't', switchWorkspace }) }));
jest.mock('../lib/api', () => ({ organizationsApi: { create: jest.fn(), list: jest.fn().mockResolvedValue({ success: false }) } }));

const show = (reload = jest.fn()) => {
  render(<WorkspaceSwitcher reload={reload} />, { wrapper: MemoryRouter });
  return reload;
};

describe('WorkspaceSwitcher (AUT-341)', () => {
  beforeEach(() => switchWorkspace.mockReset());

  it('shows the active workspace, lists the others, and reloads on Home after switching', async () => {
    user = { userType: 'taskflow', activeOrganizationId: 'w0', organizations: orgs(2), canCreateWorkspace: true };
    switchWorkspace.mockResolvedValue({ ok: true });
    const reload = show();
    fireEvent.click(screen.getByRole('button', { name: /Workspace: Workspace 0/ }));
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([expect.stringContaining('Workspace 0'), expect.stringContaining('Workspace 1')]);
    expect(screen.getByText('Workspace settings')).toBeTruthy();
    expect(screen.getByText('Create workspace')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('option', { name: /Workspace 1/ })); });
    expect(switchWorkspace).toHaveBeenCalledWith('w1');
    expect(reload).toHaveBeenCalled();
  });

  it('offers a search past five workspaces, and closes on Escape', () => {
    user = { userType: 'taskflow', activeOrganizationId: 'w0', organizations: orgs(7) };
    show();
    fireEvent.click(screen.getByRole('button', { name: /Switch workspace/ }));
    fireEvent.change(screen.getByLabelText('Find a workspace'), { target: { value: '6' } });
    expect(screen.getAllByRole('option')).toHaveLength(1);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('keeps you where you are when the switch is refused', async () => {
    user = { userType: 'taskflow', activeOrganizationId: 'w0', organizations: orgs(2) };
    switchWorkspace.mockResolvedValue({ ok: false, error: 'This workspace is archived' });
    const reload = show();
    fireEvent.click(screen.getByRole('button', { name: /Switch workspace/ }));
    await act(async () => { fireEvent.click(screen.getByRole('option', { name: /Workspace 1/ })); });
    expect(screen.getByRole('alert').textContent).toBe('This workspace is archived');
    expect(reload).not.toHaveBeenCalled();
  });

  it('hides Create workspace when not allowed, and the whole switcher with one workspace (AUT-344)', () => {
    user = { userType: 'taskflow', activeOrganizationId: 'w0', organizations: orgs(2) };
    const first = render(<WorkspaceSwitcher />, { wrapper: MemoryRouter });
    fireEvent.click(screen.getByRole('button', { name: /Switch workspace/ }));
    expect(screen.queryByText('Create workspace')).toBeNull();
    first.unmount();
    user = { userType: 'taskflow', activeOrganizationId: 'w0', organizations: orgs(1) };
    render(<WorkspaceSwitcher />, { wrapper: MemoryRouter });
    expect(screen.queryByRole('button', { name: /Switch workspace/ })).toBeNull();
  });
});
