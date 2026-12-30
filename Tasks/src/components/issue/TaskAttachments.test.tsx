import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import TaskAttachments from './TaskAttachments';
import { attachmentsApi, type Attachment } from '../../lib/api';

jest.mock('../../config', () => ({ API_ORIGIN: '' }));
jest.mock('../../lib/api', () => ({
  uploadFile: jest.fn(),
  attachmentsApi: { list: jest.fn(), add: jest.fn(), remove: jest.fn(), listDeleted: jest.fn(), restore: jest.fn() },
}));

const file = (id: string, extra: Partial<Attachment> = {}): Attachment => ({
  _id: id,
  issue: 'i1',
  url: `/api/uploads/${id}.pdf`,
  originalName: `${id}.pdf`,
  mimeType: 'application/pdf',
  size: 10,
  uploadedBy: { _id: 'u1', name: 'Me' },
  createdAt: '2026-12-01T00:00:00.000Z',
  ...extra,
});
const api = attachmentsApi as jest.Mocked<typeof attachmentsApi>;

describe('TaskAttachments deleted files (AUT-289)', () => {
  beforeEach(() => jest.resetAllMocks());

  it('lists your deleted attachments and restores one', async () => {
    api.listDeleted.mockResolvedValue({ success: true, data: [file('old', { deletedAt: '2026-12-20T00:00:00.000Z', restoreUntil: '2027-01-19T00:00:00.000Z' })] } as never);
    api.restore.mockResolvedValue({ success: true, data: file('old') } as never);
    const changed = jest.fn();
    render(<TaskAttachments issueId="i1" attachments={[]} currentUserId="u1" token="t" onAttachmentsChange={changed} />);
    expect(await screen.findByText('Deleted by you')).toBeTruthy();
    expect(screen.getByText(/^until 19.01.2027$/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    await waitFor(() => expect(api.restore).toHaveBeenCalledWith('i1', 'old', 't'));
    await waitFor(() => expect(changed).toHaveBeenCalled());
  });

  it('shows nothing extra when there are no deleted attachments', async () => {
    api.listDeleted.mockResolvedValue({ success: true, data: [] } as never);
    render(<TaskAttachments issueId="i1" attachments={[file('a')]} currentUserId="u1" token="t" onAttachmentsChange={jest.fn()} />);
    await waitFor(() => expect(api.listDeleted).toHaveBeenCalled());
    expect(screen.queryByText('Deleted by you')).toBeNull();
  });
});
