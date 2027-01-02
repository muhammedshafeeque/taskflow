import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

jest.mock('../hooks/useIsPhone', () => ({ useIsPhone: () => true }));
jest.mock('../contexts/useAuth', () => ({ useAuth: () => ({ token: '', user: { id: 'jo', role: 'user', permissions: [] }, logout: jest.fn() }) }));
jest.mock('../contexts/useNotifications', () => ({ useNotifications: () => ({ inboxUnreadCount: 0, notifications: [], unreadCount: 0 }) }));
jest.mock('./CommandPalette', () => ({ __esModule: true, default: () => null }));
jest.mock('./IdeExtensionHeaderControl', () => ({ __esModule: true, default: () => null }));
jest.mock('./WorkspaceSwitcher', () => ({ __esModule: true, default: () => null }));
jest.mock('./WorkspaceLinkBanner', () => ({ __esModule: true, default: () => null }));
jest.mock('./NotificationToast', () => ({ __esModule: true, default: () => null }));
jest.mock('./SuccessToast', () => ({ __esModule: true, default: () => null }));
jest.mock('./bookmarks/PinPageButton', () => ({ __esModule: true, default: () => null }));
jest.mock('../lib/api', () => ({ projectsApi: {}, issuesApi: {}, getIssueKey: () => '' }));
jest.mock('../appVersion', () => ({ APP_VERSION: '1.0.0' }));
jest.mock('../config', () => ({ API_BASE: '', apiOriginLink: (p: string) => p }));

import Layout from './Layout';

const nav = [
  { to: '/me/overview', label: 'Overview', icon: null },
  { to: '/me/leave', label: 'Leave', icon: null, group: 'Time & leave' },
  { to: '/me/holidays', label: 'Holidays', icon: null, group: 'Time & leave' },
];

describe('the sidebar on a phone (AUT-408)', () => {
  it('is a menu that opens over the page, with group names and the current page marked', () => {
    render(
      <MemoryRouter initialEntries={['/me/leave']}>
        <Layout navItems={nav} moduleTitle="My Workspace">
          <p>Page body</p>
        </Layout>
      </MemoryRouter>
    );
    const open = screen.getByRole('button', { name: 'Open menu' });
    expect(open.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('link', { name: 'Leave' })).toBeNull();
    act(() => {
      fireEvent.click(open);
    });
    expect(screen.getByRole('button', { name: 'Open menu' }).getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('Time & leave')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Leave' }).getAttribute('aria-current')).toBe('page');
    act(() => {
      fireEvent.click(screen.getByRole('link', { name: 'Holidays' }));
    });
    // A new page closes the menu.
    expect(screen.queryByRole('link', { name: 'Holidays' })).toBeNull();
    expect(screen.getByText('Page body')).toBeTruthy();
  });
});
