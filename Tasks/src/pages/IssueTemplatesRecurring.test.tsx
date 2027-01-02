import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import IssueTemplatesRecurring from './IssueTemplatesRecurring';
import { projectsApi } from '../lib/api';

jest.mock('../lib/api', () => ({
  projectsApi: {
    get: jest.fn(),
    getMembers: jest.fn(),
    listIssueTemplates: jest.fn(),
    listRecurringIssues: jest.fn(),
    createIssueTemplate: jest.fn(),
    updateIssueTemplate: jest.fn(),
    deleteIssueTemplate: jest.fn(),
    createRecurringIssue: jest.fn(),
    updateRecurringIssue: jest.fn(),
    setRecurringIssueState: jest.fn(),
  },
}));
jest.mock('../contexts/useAuth', () => ({ useAuth: () => ({ token: 't' }) }));
jest.mock('../hooks/useProjectPermissions', () => ({ useProjectPermissions: () => ({ can: () => true }) }));

const series = {
  _id: 's1',
  fields: { title: 'Weekly report {date}' },
  dueOffsetDays: 2,
  rule: { frequency: 'weekly', weekdays: [1], time: '09:00', timeZone: 'Asia/Kolkata' },
  startDate: '2026-12-01',
  endDate: null,
  status: 'active',
  nextRunAt: '2026-12-28T03:30:00.000Z',
  lastRunAt: null,
  createdCount: 3,
  upcoming: [],
  history: [{ at: '2026-12-21T03:30:00.000Z', by: null, action: 'issue_created', issueKey: 'OPS-9' }],
};

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/projects/p/templates']}>
      <Routes>
        <Route path="/projects/:projectId/templates" element={<IssueTemplatesRecurring />} />
      </Routes>
    </MemoryRouter>
  );
}

describe('templates and recurring issues page (AUT-129)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (projectsApi.get as jest.Mock).mockResolvedValue({ success: true, data: { _id: 'p', name: 'Ops', key: 'OPS', issueTypes: [{ id: 'bug', name: 'Bug', order: 0 }, { id: 'task', name: 'Task', order: 1 }], priorities: [{ id: 'h', name: 'High', order: 0 }] } });
    (projectsApi.getMembers as jest.Mock).mockResolvedValue({ success: true, data: [{ user: { _id: 'u1', name: 'Ben' } }] });
    (projectsApi.listIssueTemplates as jest.Mock).mockResolvedValue({ success: true, data: [{ _id: 't1', name: 'Bug report', issueType: 'Bug', isDefault: true, description: '', checklist: ['Reproduced'], labels: ['triage'], customFieldValues: {} }] });
    (projectsApi.listRecurringIssues as jest.Mock).mockResolvedValue({ success: true, data: [series] });
  });

  it('lists templates and series, and pauses a series', async () => {
    (projectsApi.setRecurringIssueState as jest.Mock).mockResolvedValue({ success: true, data: { ...series, status: 'paused' } });
    renderPage();
    expect(await screen.findByText('Default for Bug')).toBeTruthy();
    expect(screen.getByText(/1 checklist items · triage/)).toBeTruthy();
    expect(screen.getByText(/Every week on Mon at 09:00 \(Asia\/Kolkata\)/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'History' }));
    expect(screen.getByText(/issue created OPS-9/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    await waitFor(() => expect(projectsApi.setRecurringIssueState).toHaveBeenCalledWith('p', 's1', 'pause', 't'));
  });

  it('creates a template and starts a monthly series', async () => {
    (projectsApi.createIssueTemplate as jest.Mock).mockResolvedValue({ success: true, data: {} });
    (projectsApi.createRecurringIssue as jest.Mock).mockResolvedValue({ success: true, data: series });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'New template' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Story' } });
    fireEvent.change(screen.getByLabelText('Checklist, one item per line'), { target: { value: 'Acceptance criteria\n\nDemo' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save template' }));
    await waitFor(() => expect(projectsApi.createIssueTemplate).toHaveBeenCalledWith('p', expect.objectContaining({ name: 'Story', checklist: ['Acceptance criteria', 'Demo'], issueType: null }), 't'));

    fireEvent.click(screen.getByRole('button', { name: 'New recurring issue' }));
    fireEvent.change(screen.getByLabelText(/Issue title/), { target: { value: 'Patch servers' } });
    fireEvent.change(screen.getByLabelText('Repeats'), { target: { value: 'monthly' } });
    fireEvent.change(screen.getByLabelText('Day of the month'), { target: { value: '15' } });
    fireEvent.change(screen.getByLabelText('Due days after it is made'), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start series' }));
    await waitFor(() =>
      expect(projectsApi.createRecurringIssue).toHaveBeenCalledWith(
        'p',
        expect.objectContaining({ fields: expect.objectContaining({ title: 'Patch servers' }), rule: expect.objectContaining({ frequency: 'monthly', monthDay: 15, time: '09:00' }), dueOffsetDays: 3 }),
        't'
      )
    );
  });

  it('edits a series and keeps its schedule (AUT-443)', async () => {
    (projectsApi.updateRecurringIssue as jest.Mock).mockResolvedValue({ success: true, data: series });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Weekly report {date}' }));
    const title = screen.getByLabelText(/Issue title/) as HTMLInputElement;
    expect(title.value).toBe('Weekly report {date}');
    fireEvent.change(title, { target: { value: 'Weekly status {date}' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save series' }));
    await waitFor(() =>
      expect(projectsApi.updateRecurringIssue).toHaveBeenCalledWith(
        'p',
        's1',
        expect.objectContaining({
          fields: expect.objectContaining({ title: 'Weekly status {date}' }),
          rule: expect.objectContaining({ frequency: 'weekly', weekdays: [1], time: '09:00', timeZone: 'Asia/Kolkata' }),
          startDate: '2026-12-01',
          dueOffsetDays: 2,
        }),
        't'
      )
    );
  });
});
