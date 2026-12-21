import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { timesheetDraftApi, type TimesheetDraftDay, type TimesheetDraftEntry, type TimesheetWeekDraft } from '../../lib/api';
import TimesheetDraft from './TimesheetDraft';

jest.mock('../../lib/api', () => ({ timesheetDraftApi: { week: jest.fn(), issues: jest.fn(), accept: jest.fn(), submit: jest.fn(), setGithubName: jest.fn() } }));
jest.mock('../../contexts/useAuth', () => ({ useAuth: () => ({ token: 't', user: { id: 'jo', permissions: ['taskflow.timesheet.submit'] } }) }));
const m = timesheetDraftApi as jest.Mocked<typeof timesheetDraftApi>;

const entry = (key: string, more: Partial<TimesheetDraftEntry>): TimesheetDraftEntry => ({ key, source: 'activity', projectId: 'p1', projectName: 'Shop', issue: { id: key, key, title: 'Title', projectId: 'p1' }, minutes: 120, description: '3 commits', reasons: ['3 commits'], ready: true, billable: true, lane: null, ...more });
const day = (date: string, more: Partial<TimesheetDraftDay>): TimesheetDraftDay => ({ date, state: 'work', offReason: null, target: 480, logged: 0, quiet: null, notes: [], entries: [], ...more });
const week: TimesheetWeekDraft = {
  weekStart: '2026-12-07', today: '2026-12-18', status: null, githubName: '', usesGithub: false,
  days: [
    day('2026-12-07', { quiet: 'afternoon', entries: [entry('S-1', { lane: { id: 'dev', left: 60 } }), entry('meet', { source: 'meeting', issue: null, description: 'Stand-up', minutes: 30, ready: false })] }),
    ...['08', '09', '10', '11'].map((d) => day(`2026-12-${d}`, { state: 'off', offReason: 'On leave', target: 0 })),
    ...['12', '13'].map((d) => day(`2026-12-${d}`, { state: 'off', offReason: 'Day off', target: 0 })),
  ],
};

it('logs only after a click, with the changes made, and submits only when everything was logged', async () => {
  m.week.mockResolvedValue({ success: true, data: week } as never);
  m.issues.mockResolvedValue({ success: true, data: [{ id: 'S-2', key: 'S-2', title: 'Meetings', projectId: 'p1', projectName: 'Shop', lane: null }] } as never);
  m.accept.mockResolvedValueOnce({ success: true, data: { logged: 1, failed: 1, results: [{ key: 'S-1', ok: false, message: 'A reason is needed' }, { key: 'meet', ok: true }] } } as never);
  m.submit.mockResolvedValue({ success: true } as never);
  render(<MemoryRouter><TimesheetDraft onChanged={jest.fn()} /></MemoryRouter>);
  expect(await screen.findByText(/6h unaccounted: nothing found in the afternoon/)).toBeTruthy();
  expect(screen.getAllByText('On leave')).toHaveLength(4);
  expect((screen.getByLabelText('Log Stand-up') as HTMLInputElement).disabled).toBe(true);
  expect(m.accept).not.toHaveBeenCalled();

  fireEvent.change(screen.getByLabelText('Time for S-1'), { target: { value: '180' } });
  fireEvent.change(screen.getByLabelText('Overrun reason for S-1'), { target: { value: 'Harder' } });
  fireEvent.click(screen.getByText('Choose issue'));
  fireEvent.click(await screen.findByText('S-2'));
  fireEvent.click(screen.getByText('Log and submit week'));
  await waitFor(() => expect(m.accept).toHaveBeenCalledWith('2026-12-07', [
    { key: 'S-1', date: '2026-12-07', issueId: 'S-1', minutes: 180, description: '3 commits', billable: true, laneId: 'dev', overrunReason: 'Harder' },
    { key: 'meet', date: '2026-12-07', issueId: 'S-2', minutes: 30, description: 'Stand-up', billable: true },
  ], 't'));
  expect(await screen.findByText('A reason is needed')).toBeTruthy();
  expect(m.submit).not.toHaveBeenCalled();
  m.accept.mockResolvedValueOnce({ success: true, data: { logged: 2, failed: 0, results: [] } } as never);
  fireEvent.click(await screen.findByText('Log and submit week'));
  await waitFor(() => expect(m.submit).toHaveBeenCalledWith('2026-12-07', 't'));
});
