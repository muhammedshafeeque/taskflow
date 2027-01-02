import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { api } from '../../lib/api';
import SelfService from './SelfService';
import { defaultMyPage, MY_PAGES, visibleMyPages } from './myWorkspacePages';
import { buildMyWorkspaceNav } from '../../components/moduleNavigation';

jest.mock('../../lib/api', () => ({ api: { get: jest.fn() }, downloadProtectedFile: jest.fn() }));
jest.mock('../hrms/ShiftsRoster', () => ({ MyShiftCard: () => <p>Your shift card</p> }));
jest.mock('../../contexts/useAuth', () => ({ useAuth: () => ({ token: 't', user: { id: 'jo', role: 'user', permissions: ['taskflow.self.directory.read'] } }) }));
const m = api as jest.Mocked<typeof api>;

const everything = { role: 'user', permissions: ['taskflow.self.profile.read', 'taskflow.self.leave.apply', 'taskflow.self.attendance.mark', 'taskflow.self.payslip.read', 'taskflow.self.expense.claim', 'taskflow.self.asset.read', 'taskflow.self.directory.read'] };
const directoryOnly = { role: 'user', permissions: ['taskflow.self.directory.read'] };

function Where() {
  const l = useLocation();
  return <output data-testid="where">{l.pathname + l.search}</output>;
}
const open = (path: string) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/me" element={<><SelfService /><Where /></>} />
        <Route path="/me/policies/:id" element={<><SelfService /><Where /></>} />
        <Route path="/me/:page" element={<><SelfService /><Where /></>} />
      </Routes>
    </MemoryRouter>
  );

beforeEach(() => {
  jest.clearAllMocks();
  m.get.mockImplementation((path: string) => Promise.resolve({ success: true, data: path === '/me/hr/team' ? { people: [] } : [] }) as never);
});

describe('My Workspace pages (AUT-404)', () => {
  it('groups every page that used to be a tab, each once', () => {
    const ids = MY_PAGES.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const tab of ['profile', 'leave', 'attendance', 'payslips', 'expenses', 'assets', 'directory', 'assistant', 'shift', 'documents', 'training', 'surveys', 'cases', 'purchases', 'resign', 'policies', 'checklists', 'team', 'holidays']) {
      expect(ids).toContain(tab);
    }
    expect([...new Set(MY_PAGES.map((p) => p.group))]).toEqual([undefined, 'Time & leave', 'Pay & claims', 'My info', 'Growth', 'Company & help', 'My team']);
  });

  it('hides pages without their permission, empty groups, and My team for non-managers', () => {
    const shown = visibleMyPages(directoryOnly, false).map((p) => p.id);
    expect(shown).not.toContain('payslips');
    expect(shown).not.toContain('team');
    expect(shown).toContain('holidays');
    expect(visibleMyPages(everything, true).map((p) => p.id)).toContain('team');
    const nav = buildMyWorkspaceNav(directoryOnly);
    expect(nav.every((i) => i.to.startsWith('/me/'))).toBe(true);
    expect(nav[0]).toMatchObject({ to: '/me/overview', label: 'Overview', group: undefined });
    expect(nav.some((i) => i.group === 'My team')).toBe(false);
    expect(buildMyWorkspaceNav({ role: 'user', permissions: [] })).toEqual([]);
  });

  it('opens Overview on /me (AUT-405)', () => {
    expect(defaultMyPage(everything, false)?.id).toBe('overview');
    expect(defaultMyPage(directoryOnly, false)?.id).toBe('overview');
  });

  it('gives each page its own address, and old ?tab= links open the same page', async () => {
    open('/me?tab=holidays');
    expect(await screen.findByText('No holidays are set up for the year ahead. HR adds them in HR settings.')).toBeTruthy();
    expect(screen.getByTestId('where').textContent).toBe('/me/holidays');
  });

  it('opens a page at its own address', async () => {
    open('/me/shift');
    expect(await screen.findByText('Your shift card')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'My shift' })).toBeTruthy();
  });

  it('says so on a direct link to a page without access, to My team for a non-manager, and to no page', async () => {
    const a = open('/me/payslips');
    expect(await screen.findByText(/You don't have access to Payslips/)).toBeTruthy();
    a.unmount();
    const b = open('/me/team');
    expect(await screen.findByText('My team is for people who manage someone.')).toBeTruthy();
    b.unmount();
    open('/me/nope');
    expect(await screen.findByText(/There is no page here/)).toBeTruthy();
  });
});
