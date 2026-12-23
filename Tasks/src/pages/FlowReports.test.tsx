import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import FlowReports from './FlowReports';
import { boardsApi, projectsApi } from '../lib/api';

jest.mock('../lib/api', () => ({
  projectsApi: { get: jest.fn(), getMembers: jest.fn(), getFlowReport: jest.fn() },
  boardsApi: { list: jest.fn() },
}));
jest.mock('../contexts/useAuth', () => ({ useAuth: () => ({ token: 't' }) }));
// Charts need a real layout; the numbers and tables are what this test checks.
jest.mock('../components/charts/ResponsiveContainer', () => ({ ResponsiveContainer: () => null }));

const report = {
  project: { id: 'p', name: 'Support', key: 'SUP' },
  board: null,
  from: '2026-12-01',
  to: '2026-12-14',
  statuses: [
    { name: 'To Do', closed: false, started: false },
    { name: 'Doing', closed: false, started: true },
    { name: 'Done', closed: true, started: false },
  ],
  cumulativeFlow: [{ date: '2026-12-01', counts: { 'To Do': 1, Doing: 0, Done: 0 } }],
  cycleTime: { p50: 2, p85: 6, p95: 6, count: 2 },
  leadTime: { p50: 4, p85: 8, p95: 8, count: 3 },
  finished: [{ key: 'SUP-1', title: 'A', type: 'Task', doneAt: '2026-12-05', leadDays: 4, cycleDays: 2 }],
  throughput: [{ weekStart: '2026-11-30', done: 1 }],
  ageingWip: [{ key: 'SUP-3', title: 'Stuck one', type: 'Task', status: 'Doing', assignee: 'Ana', daysInStatus: 12, daysSinceStart: 13, beyondP85: true }],
};

describe('flow reports page (AUT-128)', () => {
  beforeEach(() => {
    (projectsApi.get as jest.Mock).mockResolvedValue({ success: true, data: { _id: 'p', name: 'Support', key: 'SUP', issueTypes: [{ id: 'bug', name: 'Bug', order: 0 }] } });
    (projectsApi.getMembers as jest.Mock).mockResolvedValue({ success: true, data: [{ user: { _id: 'u1', name: 'Ana' } }] });
    (boardsApi.list as jest.Mock).mockResolvedValue({ success: true, data: { data: [{ _id: 'b1', name: 'Kanban' }] } });
    (projectsApi.getFlowReport as jest.Mock).mockResolvedValue({ success: true, data: report });
  });

  it('shows cycle and lead time, finished count and ageing work, and refetches with filters', async () => {
    render(
      <MemoryRouter initialEntries={['/projects/p/flow']}>
        <Routes>
          <Route path="/projects/:projectId/flow" element={<FlowReports />} />
        </Routes>
      </MemoryRouter>
    );
    expect(await screen.findByText('Stuck one')).toBeTruthy();
    expect(screen.getByText('85% within 6 d')).toBeTruthy();
    expect(screen.getByText('85% within 8 d')).toBeTruthy();
    expect(screen.getByText('1 older than 85% of finished work')).toBeTruthy();
    await waitFor(() => expect(screen.getAllByRole('option').map((o) => o.textContent)).toContain('Kanban'));
    fireEvent.change(screen.getByLabelText('Board'), { target: { value: 'b1' } });
    fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'Bug' } });
    fireEvent.change(screen.getByLabelText('Assignee'), { target: { value: 'u1' } });
    await waitFor(() =>
      expect(projectsApi.getFlowReport).toHaveBeenLastCalledWith('p', expect.objectContaining({ board: 'b1', type: ['Bug'], assignee: ['u1'] }), 't')
    );
  });
});
