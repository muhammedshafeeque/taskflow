import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import ProjectGovernance from '../ProjectGovernance';
import { api } from '../../lib/api';

jest.mock('../../contexts/useAuth', () => ({ useAuth: () => ({ token: 't', user: { permissions: [] } }) }));
jest.mock('../../lib/api', () => ({ api: { get: jest.fn(), put: jest.fn(), post: jest.fn(), patch: jest.fn() }, projectsApi: { getMembers: jest.fn().mockResolvedValue({ success: true, data: [] }) } }));

const schedule = { frequency: 'off', weekday: 5, monthDay: 1, shareWithCustomer: true, emailCustomer: true, reminderUserIds: [], nextDue: null, customerOrgs: 1 };
const report = { _id: 'r1', title: 'Week 50', periodStart: '2026-12-04', periodEnd: '2026-12-10', health: 'green', summary: 'All fine', shareWithCustomer: true, scheduledFor: '2026-12-11', metrics: {} };
const show = (url: string) =>
  render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route path="/projects/:projectId/governance" element={<ProjectGovernance />} />
      </Routes>
    </MemoryRouter>
  );

beforeEach(() => {
  (api.get as jest.Mock).mockImplementation(async (path: string) => ({ success: true, data: path.endsWith('/schedule') ? schedule : [report] }));
});

it('a reminder link opens the draft, and publishing it emails the customer (AUT-103)', async () => {
  (api.patch as jest.Mock).mockResolvedValue({ success: true, data: { emailed: 2 } });
  show('/projects/p1/governance?report=r1');
  fireEvent.click(await screen.findByText('Publish'));
  expect((await screen.findByRole('status')).textContent).toContain('Emailed 2 portal users');
  expect((api.patch as jest.Mock).mock.calls[0][1]).toMatchObject({ publish: true, emailCustomer: true });
  expect(screen.queryByText('Publish')).toBeNull();
});

it('saves a weekly schedule', async () => {
  (api.put as jest.Mock).mockResolvedValue({ success: true, data: { ...schedule, frequency: 'weekly', nextDue: '2026-12-18' } });
  show('/projects/p1/governance');
  fireEvent.click(screen.getByText('Status reports'));
  await waitFor(() => expect((screen.getByText('Schedule') as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByText('Schedule'));
  fireEvent.change(screen.getByLabelText('Draft a report'), { target: { value: 'weekly' } });
  fireEvent.click(screen.getByText('Save'));
  expect(await screen.findByText('Next draft: 2026-12-18')).toBeTruthy();
  expect((api.put as jest.Mock).mock.calls[0][1]).toMatchObject({ frequency: 'weekly', weekday: 5 });
});
