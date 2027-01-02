import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { api } from '../../lib/api';
import { OverviewTab } from './SelfService';

jest.mock('../../lib/api', () => ({ api: { get: jest.fn() }, downloadProtectedFile: jest.fn() }));
jest.mock('../hrms/PunchClock', () => ({ MyClockCard: () => <p>Clock card</p> }));
let perms: string[] = [];
jest.mock('../../contexts/useAuth', () => ({ useAuth: () => ({ token: 't', user: { id: 'jo', role: 'user', permissions: perms } }) }));
const m = api as jest.Mocked<typeof api>;
const ALL = ['taskflow.self.profile.read', 'taskflow.self.leave.apply', 'taskflow.self.attendance.mark', 'taskflow.self.payslip.read', 'taskflow.self.expense.claim'];
const day = (n: number) => new Date(Date.now() + n * 86_400_000).toLocaleDateString('en-CA');

type Answer = { success: boolean; data?: unknown; message?: string };
function answer(map: Record<string, Answer>) {
  m.get.mockImplementation((path: string) => Promise.resolve(map[path] ?? { success: true, data: [] }) as never);
}
const show = (toAccept = 0) => render(<MemoryRouter><OverviewTab policiesToAccept={toAccept} /></MemoryRouter>);

beforeEach(() => {
  jest.clearAllMocks();
  perms = ALL;
});

describe('My Workspace Overview (AUT-405)', () => {
  it('shows today, leave, the next holiday, open requests, the latest payslip without amounts, and what to do', async () => {
    answer({
      '/me/hr/holidays': { success: true, data: [{ id: 'h', date: day(3), name: 'Republic Day', optional: false, toBeConfirmed: false, location: null }] },
      '/me/hr/leave/balances': { success: true, data: [{ leaveTypeId: 'c', name: 'Casual', available: 4 }] },
      '/me/hr/leave': { success: true, data: [{ _id: 'l1', status: 'pending', startDate: day(5), leaveTypeId: { name: 'Casual' } }, { _id: 'l2', status: 'approved', startDate: day(-9) }] },
      '/me/hr/attendance-requests': { success: true, data: { requests: [{ _id: 'a1', state: 'pending', kind: 'correction', dates: [day(-1)] }] } },
      '/me/hr/payslips': { success: true, data: [{ runId: 'r', period: '2026-12', gross: 50000, net: 45000, currency: 'INR' }] },
      '/me/hr/trainings': { success: true, data: { trainings: [{ status: 'overdue', training: { title: 'Safety' } }] } },
    });
    show(2);
    expect(await screen.findByText('Clock card')).toBeTruthy();
    expect(await screen.findByText('Republic Day')).toBeTruthy();
    expect(screen.getByText(/in 3 days/)).toBeTruthy();
    expect(await screen.findByText('Casual')).toBeTruthy();
    expect(screen.getByText('Apply for leave')).toBeTruthy();
    expect(await screen.findByText('Leave: Casual')).toBeTruthy();
    expect(screen.getByText('Attendance correction')).toBeTruthy();
    const pay = screen.getByRole('region', { name: 'Latest payslip' });
    expect(await within(pay).findByText('2026-12')).toBeTruthy();
    expect(pay.textContent).not.toMatch(/45,?000|50,?000/);
    expect(await screen.findByText('2 policies to read and accept')).toBeTruthy();
    expect(screen.getByText('1 training to complete')).toBeTruthy();
  });

  it('hides the cards the person has no permission for, and To do when there is nothing to do', async () => {
    perms = ['taskflow.self.directory.read'];
    answer({});
    show();
    expect(await screen.findByText('No holidays are set up for the year ahead.')).toBeTruthy();
    expect(screen.queryByText('Clock card')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Leave' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Latest payslip' })).toBeNull();
    expect(await screen.findByText('Nothing waiting on anyone.')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'To do' })).toBeNull();
  });

  it('keeps the page when one card fails', async () => {
    answer({ '/me/hr/payslips': { success: false, message: 'Server error' } });
    show();
    const pay = await screen.findByRole('region', { name: 'Latest payslip' });
    expect(await within(pay).findByText(/Couldn't load this: Server error/)).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Next holiday' })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Leave' })).toBeTruthy();
  });

  it('says who to contact when there is no employee record', async () => {
    answer({ '/me/hr/holidays': { success: false, message: 'No employee record is linked to your account yet — ask HR to add you.' } });
    show();
    expect(await screen.findByText(/ask HR to add you/)).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Leave' })).toBeNull();
  });
});
