import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { guardApi, type GuardAlertDetail, type GuardAlertRow } from '../../lib/api';
import { ControlGuard } from './ControlGuard';

let permissions: string[] = [];
jest.mock('../../contexts/useAuth', () => ({ useAuth: () => ({ token: 't', user: { id: 'fay', role: 'user', permissions } }) }));
jest.mock('../../lib/api', () => ({ guardApi: { alerts: jest.fn(), alert: jest.fn(), decide: jest.fn(), setOwner: jest.fn(), addNote: jest.fn(), run: jest.fn(), settings: jest.fn(), saveSettings: jest.fn() }, coreApi: { people: jest.fn() } }));
const m = guardApi as jest.Mocked<typeof guardApi>;
const ok = <T,>(data: T) => Promise.resolve({ success: true, data }) as never;

const row: GuardAlertRow = { id: 'a1', detector: 'expense_duplicate', label: 'Same expense claimed twice', area: 'expenses', level: 'high', summary: 'EXP-2 has the same receipt as EXP-1', status: 'open', outcome: null, owner: null, createdAt: '2026-12-19T08:00:00Z', updatedAt: '2026-12-19T08:00:00Z' };
const other: GuardAlertRow = { ...row, id: 'a2', area: 'sales', level: 'medium', summary: 'Quote became cheaper' };
const detail: GuardAlertDetail = { ...row, evidence: [{ text: 'EXP-1: Taxi', link: '/accounts/expenses', at: '2026-12-18T08:00:00Z' }], audit: [{ id: 'l1', action: 'x.y', by: 'Emil', at: '2026-12-18T08:00:00Z' }], history: [{ at: '2026-12-19T08:00:00Z', action: 'found', note: null, by: null }], reviewers: [{ id: 'fay', name: 'Fay' }] };
const show = (path = '/guard') => render(<MemoryRouter initialEntries={[path]}><ControlGuard /></MemoryRouter>);

beforeEach(() => {
  jest.clearAllMocks();
  permissions = ['taskflow.guard.finance'];
  m.alerts.mockImplementation(() => ok({ alerts: [row, other], counts: { open: 2, case: 0, done: 0 }, canManage: false, lastRun: { at: '2026-12-19T01:00:00Z', failed: ['Big jump in net pay'] } }));
  m.alert.mockImplementation(() => ok(detail));
});

describe('Control guard (AUT-110)', () => {
  it('filters by area, shows the evidence and needs a note to mark an alert as fine', async () => {
    m.decide.mockImplementation(() => ok({ ...detail, status: 'fine' }));
    show();
    expect((await screen.findByRole('status')).textContent).toContain('Big jump in net pay');
    expect(screen.queryByText('Settings')).toBeNull();
    expect(screen.queryByText('Check now')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Expenses/ }));
    expect(screen.queryByText('Quote became cheaper')).toBeNull();
    fireEvent.click(screen.getByText(row.summary));
    expect(await screen.findByText('EXP-1: Taxi')).toBeTruthy();
    expect(screen.getByText('Open record').getAttribute('href')).toBe('/accounts/expenses');
    fireEvent.click(screen.getByText('Looks fine'));
    expect((screen.getByText('Mark as fine') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Why is this all right?'), { target: { value: 'Two taxis' } });
    fireEvent.click(screen.getByText('Mark as fine'));
    await waitFor(() => expect(m.decide).toHaveBeenCalledWith('a1', { action: 'fine', note: 'Two taxis' }, 't'));
    await waitFor(() => expect(m.alerts).toHaveBeenCalledTimes(2));
  });

  it('settings: turns a check off and shows what the server refuses', async () => {
    permissions = ['taskflow.guard.manage'];
    m.settings.mockImplementation(() => ok({ lookbackDays: 90, moneyPermissions: ['taskflow.billing.'], financeOwnerId: null, accessOwnerId: null, financeReviewers: [], accessReviewers: [], detectors: [{ key: 'd', area: 'expenses', label: 'Twice', description: 'x', enabled: true, level: 'high', params: [{ key: 'days', label: 'Days', default: 7, min: 0, max: 90, value: 7 }] }] }));
    m.saveSettings.mockImplementation(() => Promise.resolve({ success: false, message: 'Not allowed' }) as never);
    show('/guard?tab=settings');
    fireEvent.click(await screen.findByLabelText('Twice'));
    fireEvent.click(screen.getByText('Save'));
    expect((await screen.findByRole('status')).textContent).toBe('Not allowed');
    expect(m.saveSettings).toHaveBeenCalledWith(expect.objectContaining({ moneyPermissions: ['taskflow.billing.'], detectors: [{ key: 'd', enabled: false, level: 'high', params: { days: 7 } }] }), 't');
  });
});
