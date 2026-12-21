import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { coreApi, radarApi, type RadarData, type Risk } from '../../lib/api';
import { RiskRadar } from './RiskRadar';

let permissions: string[] = [];
jest.mock('../../contexts/useAuth', () => ({ useAuth: () => ({ token: 't', user: { id: 'carl', role: 'user', permissions } }) }));
jest.mock('../../lib/api', () => ({
  radarApi: { get: jest.fn(), risk: jest.fn(), settings: jest.fn(), saveSettings: jest.fn(), addFollowUp: jest.fn(), followUps: jest.fn(), finishFollowUp: jest.fn() },
  coreApi: { people: jest.fn() },
}));

const m = radarApi as jest.Mocked<typeof radarApi>;
const ok = <T,>(data: T) => Promise.resolve({ success: true, data }) as never;
const risk = (more: Partial<Risk>): Risk => ({ key: 'k', ring: 'projects', type: 'project', id: 'p1', title: 'Shop', subtitle: null, link: '/projects/p1', score: 60, level: 'red', trend: null, reasons: [{ signal: 'a', label: 'Over budget', text: '120% used', points: 60 }], owner: { id: 'priya', name: 'Priya' }, departments: ['Delivery'], teamIds: ['web'], followUps: 0, ...more });
const data: RadarData = {
  computedAt: '2026-12-18T08:00:00Z', redScore: 50, amberScore: 25, failed: [], canManage: true, teams: [{ id: 'web', name: 'Web' }],
  risks: [
    risk({ key: 'projects:project:p1', trend: { change: 12, since: '2026-12-11' } }),
    risk({ key: 'customers:account:a1', ring: 'customers', type: 'account', id: 'a1', title: 'Northwind', link: '/crm/accounts/a1', score: 42, level: 'amber', owner: null, departments: [], teamIds: [], reasons: [{ signal: 'b', label: 'Overdue invoices', text: 'Invoice INV-7 21 days overdue', points: 42 }] }),
    risk({ key: 'people:employee:e1', ring: 'people', type: 'employee', id: 'e1', title: 'Devi', score: 12, level: 'watch', reasons: [{ signal: 'c', label: 'No review', text: 'No review in 12 months', points: 12 }] }),
  ],
};
const show = (path = '/radar') => render(<MemoryRouter initialEntries={[path]}><RiskRadar /></MemoryRouter>);
const list = () => within(screen.getByRole('region', { name: 'Risks' }));

beforeEach(() => {
  jest.clearAllMocks();
  permissions = ['taskflow.radar.manage'];
  m.get.mockImplementation(() => ok(data));
  m.risk.mockImplementation(() => ok({ ...data.risks[0], history: [{ day: '2026-12-11', score: 48 }, { day: '2026-12-18', score: 60 }], followUpList: [] }));
  (coreApi.people as jest.Mock).mockImplementation(() => ok([{ _id: 'priya', name: 'Priya', email: 'p@co.test' }]));
});

describe('Risk radar (AUT-106)', () => {
  it('puts each risk on the radar and in the list with its reasons; small signs only when asked', async () => {
    show();
    expect(await screen.findByRole('button', { name: 'Shop, red, score 60: 120% used' })).toBeTruthy();
    expect(list().getByText('Invoice INV-7 21 days overdue')).toBeTruthy();
    expect(list().queryByText('Devi')).toBeNull();
    fireEvent.click(screen.getByLabelText('Watch'));
    expect(list().getByText('Devi')).toBeTruthy();
  });

  it('filters by ring, department and team', async () => {
    show();
    await screen.findByText('Northwind');
    fireEvent.change(screen.getByLabelText('Team'), { target: { value: 'web' } });
    expect(list().queryByText('Northwind')).toBeNull();
    fireEvent.click(screen.getByText('Clear filters'));
    fireEvent.click(screen.getByRole('button', { name: /^Customers/ }));
    expect(list().queryByText('Shop')).toBeNull();
    expect(list().getByText('Northwind')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Department'), { target: { value: 'Delivery' } });
    expect(screen.getByText('No risk matches these filters.')).toBeTruthy();
  });

  it('opens a dot: why, the trend, the record, and assigns a follow-up to the owner', async () => {
    m.addFollowUp.mockImplementation(() => ok({}));
    show();
    fireEvent.keyDown(await screen.findByRole('button', { name: /^Shop, red/ }), { key: 'Enter' });
    expect(await screen.findByText('Score over time')).toBeTruthy();
    expect(screen.getByText('▲ Up 12 in a week')).toBeTruthy();
    expect(screen.getByText('Open record').getAttribute('href')).toBe('/projects/p1');
    fireEvent.click(screen.getByText('Assign follow-up'));
    fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'Talk to them' } });
    fireEvent.click(screen.getByText('Assign'));
    await waitFor(() => expect(m.addFollowUp).toHaveBeenCalledWith({ ring: 'projects', type: 'project', id: 'p1', assigneeId: 'priya', note: 'Talk to them', dueDate: undefined }, 't'));
  });

  it('a read-only executive sees the risk but cannot assign it (AUT-233)', async () => {
    permissions = ['taskflow.platform.executive.read'];
    show();
    fireEvent.keyDown(await screen.findByRole('button', { name: /^Shop, red/ }), { key: 'Enter' });
    expect(await screen.findByText('Score over time')).toBeTruthy();
    expect(screen.queryByText('Assign follow-up')).toBeNull();
  });

  it('says which checks failed instead of looking healthy', async () => {
    m.get.mockImplementation(() => ok({ ...data, risks: [], failed: ['Over budget'] }));
    show();
    expect((await screen.findByRole('status')).textContent).toContain('Over budget');
  });

  it('someone without the radar still gets their follow-ups, and nothing else', async () => {
    permissions = [];
    m.followUps.mockImplementation(() => ok([{ id: 'f1', ring: 'people', type: 'employee', recordId: 'e1', assignee: { id: 'carl', name: 'Carl' }, createdBy: { id: 'x', name: 'Hana' }, note: 'Look', dueDate: '2026-12-20', status: 'open', outcome: '', createdAt: '', doneAt: null, canClose: true, title: null, link: null, risk: null }]));
    m.finishFollowUp.mockImplementation(() => ok({}));
    show();
    expect(await screen.findByText('A record you can no longer open')).toBeTruthy();
    expect(screen.queryByText('Settings')).toBeNull();
    expect(m.get).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Mark done'));
    fireEvent.change(screen.getByLabelText('What came of it (optional)'), { target: { value: 'Fixed' } });
    fireEvent.click(screen.getAllByText('Mark done')[1]);
    await waitFor(() => expect(m.finishFollowUp).toHaveBeenCalledWith('f1', 'Fixed', 't'));
  });

  it('settings: tunes a weight and shows what the server refuses', async () => {
    m.settings.mockImplementation(() => ok({ redScore: 50, amberScore: 25, digestEnabled: true, digestWeekday: 1, signals: [{ key: 'a', ring: 'projects', label: 'Over budget', description: 'd', weight: 60, defaultWeight: 60, params: [{ key: 'warn', label: 'Warn from', default: 90, min: 50, max: 100, value: 90 }] }] }));
    m.saveSettings.mockImplementation(() => Promise.resolve({ success: false, message: 'Too much' }) as never);
    show('/radar?tab=settings');
    fireEvent.change(await screen.findByLabelText('Over budget: weight'), { target: { value: '0' } });
    fireEvent.click(screen.getByText('Save'));
    expect((await screen.findByRole('status')).textContent).toBe('Too much');
    expect(m.saveSettings).toHaveBeenCalledWith(expect.objectContaining({ signals: [{ key: 'a', weight: 0, params: { warn: 90 } }] }), 't');
  });
});
