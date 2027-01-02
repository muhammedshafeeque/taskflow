import { render, screen, waitFor } from '@testing-library/react';
import TaskChecklist from './TaskChecklist';
import TaskAttachments from './TaskAttachments';
import { attachmentsApi, type Attachment, type Issue } from '../../lib/api';

jest.mock('../../config', () => ({ API_ORIGIN: '' }));
jest.mock('../../lib/api', () => ({
  uploadFile: jest.fn(),
  attachmentsApi: { list: jest.fn(), add: jest.fn(), remove: jest.fn(), listDeleted: jest.fn(), restore: jest.fn() },
}));

const noop = () => undefined;
const issue = { _id: 'i1', key: 'AUT-1', checklist: [{ id: 'c1', text: 'Write tests', done: false }] } as unknown as Issue;
const pdf: Attachment = {
  _id: 'a1',
  issue: 'i1',
  url: '/api/uploads/a1.pdf',
  originalName: 'spec.pdf',
  mimeType: 'application/pdf',
  size: 10,
  uploadedBy: { _id: 'u1', name: 'Me' },
  createdAt: '2026-12-01T00:00:00.000Z',
} as Attachment;

function checklist(canEdit?: boolean) {
  render(
    <TaskChecklist
      issue={issue}
      newChecklistText=""
      addingChecklist={false}
      onNewChecklistTextChange={noop}
      onAddChecklistItem={noop}
      onToggleChecklistItem={noop}
      onRemoveChecklistItem={noop}
      onSetAddingChecklist={noop}
      {...(canEdit === undefined ? {} : { canEdit })}
    />
  );
}

describe('Remove buttons on the issue page (AUT-436)', () => {
  beforeEach(() => (attachmentsApi.listDeleted as jest.Mock).mockResolvedValue({ success: true, data: [] }));

  it('shows the checklist Remove without hover, named for its item, with a 24 px target', () => {
    checklist();
    const b = screen.getByRole('button', { name: 'Remove checklist item Write tests' });
    expect(b.className).not.toMatch(/opacity-0/);
    expect(b.className).toContain('min-h-[24px]');
    expect(b.className).toContain('focus-visible:');
  });

  it('hides the checklist Remove for someone who cannot edit the issue', () => {
    checklist(false);
    expect(screen.queryByRole('button', { name: /Remove checklist item/ })).toBeNull();
  });

  it('shows the attachment Remove without hover, and hides it without edit rights', async () => {
    const { unmount } = render(<TaskAttachments issueId="i1" attachments={[pdf]} currentUserId="u1" token="t" onAttachmentsChange={jest.fn()} />);
    const b = screen.getByRole('button', { name: 'Remove attachment spec.pdf' });
    expect(b.className).not.toMatch(/opacity-0/);
    expect(b.className).toContain('min-w-[24px]');
    await waitFor(() => expect(attachmentsApi.listDeleted).toHaveBeenCalled());
    unmount();
    render(<TaskAttachments issueId="i1" attachments={[pdf]} currentUserId="u1" token="t" onAttachmentsChange={jest.fn()} canEdit={false} />);
    expect(screen.queryByRole('button', { name: 'Remove attachment spec.pdf' })).toBeNull();
    await waitFor(() => expect(attachmentsApi.listDeleted).toHaveBeenCalled());
  });
});
