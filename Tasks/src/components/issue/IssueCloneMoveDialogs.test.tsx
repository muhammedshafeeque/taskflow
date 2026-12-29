import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CloneIssueDialog, MoveIssueDialog } from './IssueCloneMoveDialogs';
import { issuesApi, projectsApi } from '../../lib/api';

jest.mock('../../lib/api', () => ({
  issuesApi: { clone: jest.fn(), movePreview: jest.fn(), move: jest.fn() },
  projectsApi: { listAll: jest.fn() },
}));

describe('clone and move dialogs (AUT-125)', () => {
  it('clones with the chosen parts and opens the copy', async () => {
    (issuesApi.clone as jest.Mock).mockResolvedValue({ success: true, data: { _id: 'n', key: 'APP-9', cloned: 2 } });
    const onCloned = jest.fn();
    render(<CloneIssueDialog issue={{ _id: 'i', title: 'Login' }} token="t" onClose={jest.fn()} onCloned={onCloned} />);
    fireEvent.click(screen.getByLabelText('Watchers'));
    fireEvent.click(screen.getByRole('button', { name: 'Clone' }));
    await waitFor(() => expect(onCloned).toHaveBeenCalledWith('APP-9'));
    expect(issuesApi.clone).toHaveBeenCalledWith('i', expect.objectContaining({ title: 'Login (copy)', subtasks: true, watchers: true, links: false }), 't');
  });

  it('asks for a target value for each status without a match before it moves', async () => {
    (projectsApi.listAll as jest.Mock).mockResolvedValue({ success: true, data: { data: [{ _id: 'p1', key: 'APP', name: 'App' }, { _id: 'p2', key: 'OPS', name: 'Ops' }] } });
    (issuesApi.movePreview as jest.Mock).mockResolvedValue({
      success: true,
      data: {
        issue: { _id: 'i', title: 'Login' },
        issueCount: 2,
        target: { _id: 'p2', key: 'OPS', name: 'Ops', statuses: ['New', 'Doing'], types: ['Task'], priorities: ['High'], customFields: [] },
        statuses: [{ from: 'In Progress', to: null }],
        types: [{ from: 'Task', to: 'Task' }],
        priorities: [{ from: 'High', to: 'High' }],
        customFields: [],
      },
    });
    (issuesApi.move as jest.Mock).mockResolvedValue({ success: true, data: { _id: 'i', key: 'OPS-4', moved: 2, project: { _id: 'p2', key: 'OPS' } } });
    const onMoved = jest.fn();
    render(<MoveIssueDialog issue={{ _id: 'i', title: 'Login' }} currentProjectId="p1" token="t" onClose={jest.fn()} onMoved={onMoved} />);
    await waitFor(() => expect(screen.getAllByRole('option').map((o) => o.textContent)).toContain('OPS · Ops'));
    expect(screen.queryByText('APP · App')).toBeNull();
    fireEvent.change(screen.getByLabelText('Project'), { target: { value: 'p2' } });
    expect(await screen.findByText(/its 1 subtask get new OPS keys/)).toBeTruthy();
    const move = screen.getByRole('button', { name: 'Move' }) as HTMLButtonElement;
    expect(move.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Status for In Progress'), { target: { value: 'Doing' } });
    expect(move.disabled).toBe(false);
    fireEvent.click(move);
    await waitFor(() => expect(onMoved).toHaveBeenCalledWith('p2', 'OPS-4'));
    expect(issuesApi.move).toHaveBeenCalledWith('i', expect.objectContaining({ project: 'p2', statusMap: { 'In Progress': 'Doing' }, typeMap: { Task: 'Task' } }), 't');
  });
});
