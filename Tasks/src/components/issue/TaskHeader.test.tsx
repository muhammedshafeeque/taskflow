import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import TaskHeader from './TaskHeader';
import type { Issue } from '../../lib/api';

jest.mock('../../lib/api', () => ({ getIssueKey: (i: { key: string }) => i.key }));

const issue = { _id: 'i1', key: 'TSKF-7', title: 'Login fails', type: 'Bug', priority: 'High', status: 'Todo' } as unknown as Issue;

function renderAt(entries: string[]) {
  render(
    <MemoryRouter initialEntries={entries} initialIndex={entries.length - 1}>
      <Routes>
        <Route path="/projects/:projectId/board" element={<p>Board screen</p>} />
        <Route path="/projects/:projectId/issues" element={<p>Issues list</p>} />
        <Route path="/dashboard" element={<p>Dashboard</p>} />
        <Route
          path="/projects/:projectId/issues/:ticketId"
          element={<TaskHeader issue={issue} issueId="i1" projectId="p1" projectName="Task flow" />}
        />
      </Routes>
    </MemoryRouter>
  );
}

describe('TaskHeader back button (AUT-73)', () => {
  it('is called "Back" and returns to the screen the issue was opened from', () => {
    renderAt(['/projects/p1/board', '/projects/p1/issues/TSKF-7']);
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByText('Board screen')).toBeInTheDocument();
  });

  it('returns to other screens too, not only issue lists', () => {
    renderAt(['/dashboard', '/projects/p1/issues/TSKF-7']);
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByText('Dashboard')).toBeInTheDocument();
  });

  it('goes to the project issues when the issue was opened straight from a link', () => {
    renderAt(['/projects/p1/issues/TSKF-7']);
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByText('Issues list')).toBeInTheDocument();
  });

  it('still links to the project issues from the breadcrumb', () => {
    renderAt(['/projects/p1/board', '/projects/p1/issues/TSKF-7']);
    expect(screen.getByRole('link', { name: 'Task flow' })).toHaveAttribute('href', '/projects/p1/issues');
  });
});
