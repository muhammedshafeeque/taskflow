import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import TaskDetailsSidebar from './TaskDetailsSidebar';
import type { ComponentProps } from 'react';
import type { Issue } from '../../lib/api';

jest.mock('../../lib/api', () => ({}));
jest.mock('../../pages/ProjectSettings', () => ({ MetaIconGlyph: () => null }));
jest.mock('../../contexts/useAuth', () => ({ useAuth: () => ({ token: 't', user: { id: 'u1' } }) }));
jest.mock('./WatchButton', () => ({ __esModule: true, default: () => null }));
jest.mock('./IssueTimeTracking', () => ({ IssueTimeTracking: () => null }));
jest.mock('../people', () => ({ PersonSelect: () => null, toPeople: () => [] }));
jest.mock('../DateInputDDMMYYYY', () => ({ __esModule: true, default: () => null }));

const issue = { _id: 'i1', key: 'AUT-316', title: 'x', type: 'Bug', priority: 'High', status: 'Todo', labels: ['auth', 'ui'] } as unknown as Issue;
const noop = () => undefined;

function mount(canEditLabels?: boolean, onRemoveLabel = jest.fn()) {
  const props = {
    issue, project: null, users: [], watchers: [], watching: false, onWatch: noop, onUnwatch: noop,
    statusList: [], typeList: [], priorityList: [], getTypeMeta: noop, getPriorityMeta: noop, getStatusMeta: noop,
    updatingField: null, newLabel: '', workLogs: [], canViewTime: false, canLogTime: false, onUpdateField: noop,
    onUpdateFixVersions: noop, onUpdateAffectsVersions: noop, onAddLabel: noop, onRemoveLabel, onNewLabelChange: noop,
    onOpenTimeLog: noop, ...(canEditLabels === undefined ? {} : { canEditLabels }),
  };
  render(
    <MemoryRouter>
      <TaskDetailsSidebar {...(props as unknown as ComponentProps<typeof TaskDetailsSidebar>)} />
    </MemoryRouter>,
  );
  return onRemoveLabel;
}

describe('label remove buttons (AUT-416)', () => {
  it('are always visible, keep their names and have a 24 px target', () => {
    const onRemove = mount(true);
    const x = screen.getByRole('button', { name: 'Remove auth' });
    expect(x.className).not.toMatch(/opacity-0/);
    expect(x.className).toContain('h-6 w-6');
    expect(x.className).toContain('focus-visible:');
    fireEvent.click(x);
    expect(onRemove).toHaveBeenCalledWith('auth');
    expect(screen.getByPlaceholderText('Add label')).toBeTruthy();
  });

  it('are hidden, with the Add box, for someone who cannot edit the issue', () => {
    mount(false);
    expect(screen.getByText('auth')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Remove auth' })).toBeNull();
    expect(screen.queryByPlaceholderText('Add label')).toBeNull();
  });
});
